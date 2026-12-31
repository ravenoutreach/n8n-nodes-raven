import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestMethods,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
	IN8nHttpFullResponse,
	INodeListSearchResult,
	INodeExecutionData,
	INodeProperties,
	INodeType,
	INodeTypeDescription,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError, sleep } from 'n8n-workflow';
import {
	buildCreateTeamBody,
	buildLeadsQuery,
	buildOutreachDraftBody,
	describeError,
	normalizeBaseUrl,
	retryAfter,
	simplify,
	teamChoices,
	teamStillWorking,
} from './helpers';

/** How many times one request is sent again when Raven asks to wait a moment. */
const MAX_RETRIES = 3;

/** A team, picked from a list or given by its ID. */
const teamField: Omit<INodeProperties, 'name' | 'required' | 'displayOptions'> = {
	displayName: 'Team',
	type: 'resourceLocator',
	default: { mode: 'list', value: '' },
	description: 'The research team to work with',
	modes: [
		{
			displayName: 'From List',
			name: 'list',
			type: 'list',
			placeholder: 'Select a team...',
			typeOptions: { searchListMethod: 'searchTeams', searchable: true },
		},
		{
			displayName: 'By ID',
			name: 'id',
			type: 'string',
			placeholder: 'e.g. 6807d100-c782-4958-8f7f-2bd4b3869687',
			validation: [
				{
					type: 'regex',
					properties: {
						regex: '^\\s*[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\\s*$',
						errorMessage: 'Not a valid team ID',
					},
				},
			],
		},
	],
};

export class Raven implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Raven',
		name: 'raven',
		icon: { light: 'file:raven.svg', dark: 'file:raven.dark.svg' },
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description:
			'Find customers from live public websites: published emails, researched leads and first messages',
		defaults: {
			name: 'Raven',
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		usableAsTool: true,
		credentials: [
			{
				name: 'ravenApi',
				required: true,
			},
		],
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{
						name: 'Account',
						value: 'account',
						description: 'See your plan, the funds left and this month\'s work',
					},
					{
						name: 'Email',
						value: 'email',
						description: 'Find the email address a website publishes (free)',
					},
					{
						name: 'Lead',
						value: 'lead',
						description: 'Get the leads your teams found',
					},
					{
						name: 'Outreach Message',
						value: 'outreach',
						description: 'Write a first message to a company from its website',
					},
					{
						name: 'Research Team',
						value: 'team',
						description: 'Have a team find leads for you, and follow its work',
					},
				],
				default: 'email',
			},

			// --- Outreach Writer operations ---
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['outreach'] } },
				options: [
					{
						name: 'Draft Message',
						value: 'draft',
						action: 'Draft outreach message',
						description:
							'Read a website and write an email, LinkedIn message or contact form note to the company. Takes a little of your team\'s paid time.',
					},
				],
				default: 'draft',
			},

			// --- Email Finder operations ---
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['email'] } },
				options: [
					{
						name: 'Find',
						value: 'find',
						action: 'Find published email',
						description:
							'Read a website\'s home, contact and legal pages for its published email, and check that the address can get mail. Free.',
					},
				],
				default: 'find',
			},

			// --- Research Team operations ---
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['team'] } },
				options: [
					{
						name: 'Approve Plan',
						value: 'approvePlan',
						action: 'Approve team plan',
						description: 'Approve the plan a team proposed, so it starts to work',
					},
					{
						name: 'Create',
						value: 'create',
						action: 'Create research team',
						description: 'Start a team that finds leads from a brief. Its time is paid from your funds or monthly plan.',
					},
					{
						name: 'Get',
						value: 'get',
						action: 'Get research team',
						description:
							'Get a team\'s status, plan and progress. The still_working field says whether waiting longer can bring more leads.',
					},
					{
						name: 'Get Many',
						value: 'getMany',
						action: 'Get many research teams',
						description: 'List your research teams',
					},
					{
						name: 'Purge Data',
						value: 'purge',
						action: 'Purge archived team data',
						description:
							'Permanently delete what an archived team\'s research found. Rows in your Lead Lists in Raven stay.',
					},
					{
						name: 'Set State',
						value: 'setState',
						action: 'Set team state',
						description: 'Pause, resume, or archive a research team',
					},
				],
				default: 'create',
			},

			// --- Lead operations ---
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['lead'] } },
				options: [
					{
						name: 'Get Many',
						value: 'getMany',
						action: 'Get many leads',
						description: 'Get the leads of a team or one of its segments',
					},
				],
				default: 'getMany',
			},

			// --- Account operations ---
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['account'] } },
				options: [
					{
						name: 'Get Balance',
						value: 'get',
						action: 'Get account balance',
						description: 'Get the plan, the funds left, and whether the team can work now',
					},
				],
				default: 'get',
			},

			// === Outreach Writer & Email Finder fields ===
			{
				displayName: 'Website URL',
				name: 'url',
				type: 'string',
				required: true,
				default: '',
				placeholder: 'e.g. https://example.com',
				displayOptions: { show: { resource: ['outreach', 'email'] } },
				description: 'Public website URL or bare domain',
			},
			{
				displayName: 'Your Product / Offer',
				name: 'outreachProduct',
				type: 'string',
				required: true,
				typeOptions: { rows: 2 },
				default: '',
				displayOptions: { show: { resource: ['outreach'], operation: ['draft'] } },
				placeholder: 'e.g. Automated website testing for agencies',
				description: 'What you offer or why you are reaching out',
			},
			{
				displayName: 'Channel',
				name: 'outreachChannel',
				type: 'options',
				required: true,
				options: [
					{ name: 'Cold Email', value: 'email' },
					{ name: 'LinkedIn DM', value: 'linkedin' },
					{ name: 'Contact Form', value: 'contact_form' },
				],
				default: 'email',
				displayOptions: { show: { resource: ['outreach'], operation: ['draft'] } },
				description: 'Outreach format to generate',
			},
			{
				displayName: 'Also Find Published Email',
				name: 'findEmail',
				type: 'boolean',
				required: true,
				default: false,
				displayOptions: { show: { resource: ['outreach'], operation: ['draft'] } },
				description:
					'Whether to also look for the email address the website publishes. It comes back in the contact field.',
			},
			{
				displayName: 'Additional Options',
				name: 'outreachOptions',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: { show: { resource: ['outreach'], operation: ['draft'] } },
				options: [
					{
						displayName: 'Tone / CTA Instructions',
						name: 'tone',
						type: 'string',
						default: '',
						placeholder: 'e.g. Friendly, and ask for a 15 minute call',
						description: 'How the message sounds and what it asks for',
					},
					{
						displayName: 'Who Is a Good Fit',
						name: 'brief',
						type: 'string',
						typeOptions: { rows: 3 },
						default: '',
						description:
							'What makes a company a good customer for you. With it, the answer says whether this one is (matches) and why (fit_reason).',
					},
				],
			},

			// === Team Create fields ===
			{
				displayName: 'Research Brief',
				name: 'brief',
				type: 'string',
				typeOptions: { rows: 4 },
				required: true,
				default: '',
				placeholder: 'e.g. Independent Shopify agencies in Texas with 2 to 25 people that publish a contact email',
				displayOptions: { show: { resource: ['team'], operation: ['create'] } },
				description: 'Describe who to find: business type, location, observable site signals, and exclusions (20-4000 chars)',
			},
			{
				displayName: 'Your Product / Offer',
				name: 'product',
				type: 'string',
				required: true,
				typeOptions: { rows: 2 },
				default: '',
				displayOptions: { show: { resource: ['team'], operation: ['create'] } },
				placeholder: 'e.g. Automated website testing for agencies',
				description: 'What you offer the people it finds: it decides who fits and what each opening line says',
			},
			{
				displayName: 'Budget (USD)',
				name: 'budgetUsd',
				type: 'number',
				required: true,
				typeOptions: { minValue: 0, numberPrecision: 2 },
				default: 5,
				displayOptions: { show: { resource: ['team'], operation: ['create'] } },
				description: 'The most this team\'s work may come to in all: it stops there. At least 1; 0 is no limit but your funds.',
			},
			{
				displayName: 'Leads to Find',
				name: 'targetLeads',
				type: 'number',
				required: true,
				typeOptions: { minValue: 0, maxValue: 5000 },
				default: 20,
				displayOptions: { show: { resource: ['team'], operation: ['create'] } },
				description: 'The team stops once it has about this many leads. 0 leaves the number to its plan.',
			},
			{
				displayName: 'Start Without Asking',
				name: 'unattended',
				type: 'boolean',
				required: true,
				default: true,
				displayOptions: { show: { resource: ['team'], operation: ['create'] } },
				description:
					'Whether the team plans without questions and starts at once. Turned off, it asks you first and waits until its plan is approved.',
			},
			{
				displayName: 'Team Options',
				name: 'teamOptions',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: { show: { resource: ['team'], operation: ['create'] } },
				options: [
					{
						displayName: 'Daily Hours',
						name: 'dailyHours',
						type: 'number',
						typeOptions: { minValue: 0.5, maxValue: 24, numberPrecision: 1 },
						default: 3,
						description: 'The most hours a day the team works, all its teammates together',
					},
					{
						displayName: 'Exclude Domains',
						name: 'excludeDomains',
						type: 'string',
						typeOptions: { rows: 2 },
						default: '',
						description: 'Companies to leave out, by website, separated by commas or new lines',
					},
					{
						displayName: 'Exclude Emails',
						name: 'excludeEmails',
						type: 'string',
						typeOptions: { rows: 3 },
						default: '',
						description:
							'People to leave out, separated by commas or new lines. Emails are hashed in n8n (SHA-256) and only the hashes are sent; hashes work too.',
					},
					{
						displayName: 'Idempotency Key',
						name: 'idempotencyKey',
						type: 'string',
						default: '',
						description: 'Give the same value when a workflow runs again, and the team is created once',
					},
					{
						displayName: 'Lease Seconds',
						name: 'leaseSeconds',
						type: 'number',
						typeOptions: { minValue: 0, maxValue: 86400 },
						default: 0,
						description:
							'Archive and purge the team when nothing asks about it for this long (60 to 86400). 0 keeps it.',
					},
					{
						displayName: 'Max Leads Per Domain',
						name: 'maxLeadsPerDomain',
						type: 'number',
						typeOptions: { minValue: 1, maxValue: 50 },
						default: 1,
					},
					{
						displayName: 'Researchers',
						name: 'researchers',
						type: 'number',
						typeOptions: { minValue: 1, maxValue: 8 },
						default: 2,
					},
					{
						displayName: 'Team Name',
						name: 'name',
						type: 'string',
						default: '',
					},
				],
			},

			// === Team ID shared field ===
			{
				...teamField,
				name: 'teamId',
				required: true,
				displayOptions: {
					show: {
						resource: ['team'],
						operation: ['get', 'approvePlan', 'setState', 'purge'],
					},
				},
			},
			{
				displayName: 'Options',
				name: 'getOptions',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: { show: { resource: ['team'], operation: ['get'] } },
				options: [
					{
						displayName: 'Wait For',
						name: 'waitFor',
						type: 'options',
						options: [
							{ name: 'New Leads', value: 'leads' },
							{ name: 'Plan Ready', value: 'plan' },
							{ name: 'Status Change', value: 'status' },
						],
						default: 'status',
						description: 'What ends the wait early. It needs Wait Seconds.',
					},
					{
						displayName: 'Wait Seconds',
						name: 'waitSeconds',
						type: 'number',
						typeOptions: { minValue: 0, maxValue: 55 },
						default: 30,
						description: 'How long to wait for a change before answering, up to 55 seconds',
					},
				],
			},
			{
				displayName: 'Options',
				name: 'approveOptions',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: { show: { resource: ['team'], operation: ['approvePlan'] } },
				options: [
					{
						displayName: 'Plan Version',
						name: 'planVersion',
						type: 'number',
						typeOptions: { minValue: 0 },
						default: 0,
						description:
							'The version of the plan you read, so a newer one isn\'t approved unseen. 0 approves the current one.',
					},
				],
			},
			{
				displayName: 'Action',
				name: 'teamAction',
				type: 'options',
				required: true,
				options: [
					{ name: 'Pause', value: 'pause' },
					{ name: 'Resume', value: 'resume' },
					{ name: 'Archive', value: 'archive' },
				],
				default: 'pause',
				displayOptions: { show: { resource: ['team'], operation: ['setState'] } },
				description: 'Pause stops the work until you resume it. Archive ends it.',
			},
			{
				displayName: 'Options',
				name: 'teamListOptions',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: { show: { resource: ['team'], operation: ['getMany'] } },
				options: [
					{
						displayName: 'Include Archived',
						name: 'includeArchived',
						type: 'boolean',
						default: false,
						description: 'Whether to list archived teams too',
					},
				],
			},

			// === Lead Get Many fields ===
			{
				displayName: 'From',
				name: 'leadsFrom',
				type: 'options',
				required: true,
				options: [
					{ name: 'Lead List', value: 'list' },
					{ name: 'Research Team', value: 'team' },
				],
				default: 'team',
				displayOptions: { show: { resource: ['lead'], operation: ['getMany'] } },
				description: 'Whose leads to get',
			},
			{
				...teamField,
				name: 'leadsTeamId',
				required: true,
				displayOptions: {
					show: { resource: ['lead'], operation: ['getMany'], leadsFrom: ['team'] },
				},
			},
			{
				displayName: 'Lead List ID',
				name: 'leadsListId',
				type: 'string',
				required: true,
				default: '',
				placeholder: 'e.g. 030ba6b5-a705-4d71-81da-e6530fb3a9a6',
				displayOptions: {
					show: { resource: ['lead'], operation: ['getMany'], leadsFrom: ['list'] },
				},
				description: 'The ID of one of a team\'s lists, from the lists field of Research Team > Get with Simplify off',
			},
			{
				displayName: 'Return All',
				name: 'returnAll',
				type: 'boolean',
				default: true,
				displayOptions: { show: { resource: ['lead'], operation: ['getMany'] } },
				description: 'Whether to return all results or only up to a given limit',
			},
			{
				displayName: 'Limit',
				name: 'limit',
				type: 'number',
				typeOptions: { minValue: 1, maxValue: 200 },
				default: 50,
				description: 'Max number of results to return',
				displayOptions: {
					show: { resource: ['lead'], operation: ['getMany'], returnAll: [false] },
				},
			},
			{
				displayName: 'Options',
				name: 'leadOptions',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: { show: { resource: ['lead'], operation: ['getMany'] } },
				options: [
					{
						displayName: 'Wait Seconds',
						name: 'waitSeconds',
						type: 'number',
						typeOptions: { minValue: 0, maxValue: 55 },
						default: 30,
						description: 'How long to wait for leads when there are none yet, up to 55 seconds',
					},
				],
			},

			// === Every operation that answers with more than a few fields ===
			{
				displayName: 'Simplify',
				name: 'simplify',
				type: 'boolean',
				required: true,
				default: true,
				displayOptions: { hide: { operation: ['purge'] } },
				description: 'Whether to return a simplified version of the response instead of the raw data',
			},
		],
	};

	methods = {
		listSearch: {
			async searchTeams(this: ILoadOptionsFunctions, filter?: string): Promise<INodeListSearchResult> {
				const credentials = await this.getCredentials('ravenApi');
				const res = (await this.helpers.httpRequestWithAuthentication.call(this, 'ravenApi', {
					method: 'GET',
					url: `${normalizeBaseUrl(String(credentials.baseUrl ?? ''))}/v1/teams`,
					// Only an archived team can be purged, so archived ones are offered too.
					qs: { include_archived: true },
					json: true,
				})) as IDataObject;
				return { results: teamChoices(res.teams, filter) };
			},
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];
		const credentials = await this.getCredentials('ravenApi');
		const baseUrl = normalizeBaseUrl(String(credentials.baseUrl ?? ''));

		const apiCall = async (
			itemIndex: number,
			method: IHttpRequestMethods,
			path: string,
			body?: Record<string, unknown>,
			qs?: Record<string, string | number>,
			headers?: Record<string, string>,
		): Promise<IDataObject> => {
			const options: IHttpRequestOptions = {
				method,
				url: `${baseUrl}${path}`,
				json: true,
				timeout: 65_000,
				// n8n drops an error's body, which says what to fix: read it here.
				returnFullResponse: true,
				ignoreHttpStatusErrors: true,
			};
			if (body !== undefined) options.body = body;
			if (qs && Object.keys(qs).length > 0) options.qs = qs;
			if (headers && Object.keys(headers).length > 0) options.headers = headers;

			for (let attempt = 0; ; attempt++) {
				const res = (await this.helpers.httpRequestWithAuthentication.call(
					this,
					'ravenApi',
					options,
				)) as IN8nHttpFullResponse;
				if (res.statusCode < 400) {
					const data = { ...(res.body as IDataObject) };
					delete data.$schema;
					return data;
				}
				const wait = retryAfter(res.statusCode, res.body);
				if (wait === 0 || attempt === MAX_RETRIES) {
					const { message, description } = describeError(res.statusCode, res.body);
					throw new NodeApiError(this.getNode(), {} as JsonObject, {
						message,
						description,
						httpCode: String(res.statusCode),
						itemIndex,
					});
				}
				await sleep(wait * 1000);
			}
		};

		const teamIdOf = (i: number, field: string): string => {
			const id = String(this.getNodeParameter(field, i, '', { extractValue: true }) ?? '').trim();
			if (!id) throw new NodeOperationError(this.getNode(), 'Choose a team.', { itemIndex: i });
			return id;
		};

		for (let i = 0; i < items.length; i++) {
			try {
				const simple = this.getNodeParameter('simplify', i, true) as boolean;
				const add = (kind: Parameters<typeof simplify>[0], json: IDataObject) =>
					returnData.push({ json: simple ? simplify(kind, json) : json, pairedItem: { item: i } });
				const withWork = (team: IDataObject) => ({ ...team, still_working: teamStillWorking(team) });
				const resource = this.getNodeParameter('resource', i) as string;
				const operation = this.getNodeParameter('operation', i) as string;

				if (resource === 'outreach' && operation === 'draft') {
					const rawUrl = String(this.getNodeParameter('url', i) ?? '').trim();
					if (!rawUrl) {
						throw new NodeOperationError(this.getNode(), 'Website URL is required.', { itemIndex: i });
					}
					const opts = this.getNodeParameter('outreachOptions', i, {}) as IDataObject;
					const body = buildOutreachDraftBody({
						url: rawUrl,
						product: this.getNodeParameter('outreachProduct', i, '') as string,
						channel: this.getNodeParameter('outreachChannel', i, 'email') as string,
						findEmail: Boolean(this.getNodeParameter('findEmail', i, false)),
						tone: opts.tone as string | undefined,
						brief: opts.brief as string | undefined,
					});
					add('outreach', await apiCall(i, 'POST', '/v1/outreach/draft', body));
				} else if (resource === 'email' && operation === 'find') {
					const rawUrl = String(this.getNodeParameter('url', i) ?? '').trim();
					if (!rawUrl) {
						throw new NodeOperationError(this.getNode(), 'Website URL is required.', { itemIndex: i });
					}
					add('email', await apiCall(i, 'POST', '/v1/email/find', { url: rawUrl }));
				} else if (resource === 'team') {
					if (operation === 'create') {
						const brief = String(this.getNodeParameter('brief', i) ?? '').trim();
						if (!brief) {
							throw new NodeOperationError(this.getNode(), 'Research Brief is required.', { itemIndex: i });
						}
						const opts = this.getNodeParameter('teamOptions', i, {}) as IDataObject;
						const { body, extraHashChunks, extraDomainChunks } = buildCreateTeamBody({
							brief,
							product: this.getNodeParameter('product', i, '') as string,
							budgetUsd: this.getNodeParameter('budgetUsd', i, 5) as number,
							targetLeads: this.getNodeParameter('targetLeads', i, 20) as number,
							unattended: this.getNodeParameter('unattended', i, true) as boolean,
							name: opts.name as string | undefined,
							dailyHours: opts.dailyHours as number | undefined,
							researchers: opts.researchers as number | undefined,
							leaseSeconds: opts.leaseSeconds as number | undefined,
							maxLeadsPerDomain: opts.maxLeadsPerDomain as number | undefined,
							excludeEmails: opts.excludeEmails as string | undefined,
							excludeDomains: opts.excludeDomains as string | undefined,
						});
						const idemKey =
							typeof opts.idempotencyKey === 'string' && opts.idempotencyKey.trim()
								? opts.idempotencyKey.trim()
								: '';
						const headers: Record<string, string> = {};
						if (idemKey) {
							headers['Idempotency-Key'] = idemKey;
						}
						const res = await apiCall(i, 'POST', '/v1/teams', body, undefined, headers);
						const createdId = typeof res.id === 'string' ? res.id : '';
						if (createdId && (extraHashChunks.length > 0 || extraDomainChunks.length > 0)) {
							const totalChunks = Math.max(extraHashChunks.length, extraDomainChunks.length);
							for (let c = 0; c < totalChunks; c++) {
								const chunkBody: Record<string, unknown> = {};
								if (extraHashChunks[c]?.length) chunkBody.exclude_email_hashes = extraHashChunks[c];
								if (extraDomainChunks[c]?.length) chunkBody.exclude_domains = extraDomainChunks[c];
								const chunkHeaders: Record<string, string> = {};
								if (idemKey) {
									chunkHeaders['Idempotency-Key'] = `${idemKey}-excl-${c}`;
								}
								await apiCall(
									i,
									'POST',
									`/v1/teams/${encodeURIComponent(createdId)}/exclusions`,
									chunkBody,
									undefined,
									chunkHeaders,
								);
							}
						}
						add('team', withWork(res));
					} else if (operation === 'get') {
						const teamId = teamIdOf(i, 'teamId');
						const opts = this.getNodeParameter('getOptions', i, {}) as IDataObject;
						const waitSeconds = Number(opts.waitSeconds ?? 0);
						const qs: Record<string, string | number> = {};
						if (waitSeconds > 0) {
							qs.wait = Math.min(Math.round(waitSeconds), 55);
							qs.wait_for = String(opts.waitFor ?? 'status');
						}
						add('team', withWork(await apiCall(i, 'GET', `/v1/teams/${encodeURIComponent(teamId)}`, undefined, qs)));
					} else if (operation === 'getMany') {
						const opts = this.getNodeParameter('teamListOptions', i, {}) as IDataObject;
						const res = await apiCall(i, 'GET', '/v1/teams', undefined, opts.includeArchived ? { include_archived: 'true' } : {});
						for (const team of Array.isArray(res.teams) ? (res.teams as IDataObject[]) : []) {
							add('team', withWork(team));
						}
					} else if (operation === 'approvePlan') {
						const teamId = teamIdOf(i, 'teamId');
						const opts = this.getNodeParameter('approveOptions', i, {}) as IDataObject;
						const res = await apiCall(i, 'POST', `/v1/teams/${encodeURIComponent(teamId)}/plan/approve`, {
							version: Math.round(Number(opts.planVersion ?? 0)),
						});
						add('team', withWork(res));
					} else if (operation === 'setState') {
						const teamId = teamIdOf(i, 'teamId');
						const action = this.getNodeParameter('teamAction', i) as string;
						add('team', withWork(await apiCall(i, 'POST', `/v1/teams/${encodeURIComponent(teamId)}/${action}`)));
					} else if (operation === 'purge') {
						await apiCall(i, 'POST', `/v1/teams/${encodeURIComponent(teamIdOf(i, 'teamId'))}/purge`);
						returnData.push({ json: { deleted: true }, pairedItem: { item: i } });
					}
				} else if (resource === 'lead' && operation === 'getMany') {
					const fromList = this.getNodeParameter('leadsFrom', i, 'team') === 'list';
					const teamId = fromList ? '' : teamIdOf(i, 'leadsTeamId');
					const listId = fromList ? String(this.getNodeParameter('leadsListId', i, '') ?? '').trim() : '';
					if (fromList && !listId) {
						throw new NodeOperationError(this.getNode(), 'Lead List ID is required.', { itemIndex: i });
					}
					const returnAll = this.getNodeParameter('returnAll', i, true) as boolean;
					const opts = this.getNodeParameter('leadOptions', i, {}) as IDataObject;
					const waitSeconds = Number(opts.waitSeconds ?? 0);
					const limit = returnAll ? 200 : (this.getNodeParameter('limit', i, 50) as number);

					let cursor = '';
					let page = 0;
					do {
						const qs = buildLeadsQuery({
							teamId,
							listId,
							limit,
							waitSeconds: page === 0 ? waitSeconds : 0,
							cursor,
						});
						const res = await apiCall(i, 'GET', '/v1/leads', undefined, qs);
						const leads = Array.isArray(res.leads) ? (res.leads as IDataObject[]) : [];
						for (const lead of leads) {
							add('lead', lead);
						}
						cursor = typeof res.next_cursor === 'string' ? res.next_cursor : '';
						page++;
					} while (returnAll && cursor && page < 100);
				} else if (resource === 'account' && operation === 'get') {
					add('account', await apiCall(i, 'GET', '/v1/account'));
				}
			} catch (error) {
				if (this.continueOnFail()) {
					returnData.push({ json: { error: (error as Error).message }, pairedItem: { item: i } });
					continue;
				}
				if (error instanceof NodeOperationError) {
					throw new NodeOperationError(this.getNode(), error, { itemIndex: i });
				}
				throw new NodeApiError(this.getNode(), error as JsonObject, { itemIndex: i });
			}
		}

		return [returnData];
	}
}
