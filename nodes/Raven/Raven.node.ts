import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestMethods,
	IHttpRequestOptions,
	IN8nHttpFullResponse,
	INodeExecutionData,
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
	teamStillWorking,
} from './helpers';

/** How many times one request is sent again when Raven asks to wait a moment. */
const MAX_RETRIES = 3;

export class Raven implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Raven',
		name: 'raven',
		icon: 'file:raven.svg',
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
				default: 'outreach',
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
						action: 'Draft a message for a website',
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
						action: 'Find the email a website publishes',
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
						action: 'Approve a team plan',
						description: 'Approve the plan a team proposed, so it starts to work',
					},
					{
						name: 'Create',
						value: 'create',
						action: 'Create a research team',
						description: 'Start a team that finds leads from a brief. Its time is paid from your funds or monthly plan.',
					},
					{
						name: 'Get',
						value: 'get',
						action: 'Get a research team',
						description:
							'Get a team\'s status, plan and progress. The still_working field says whether waiting longer can bring more leads.',
					},
					{
						name: 'List',
						value: 'list',
						action: 'List research teams',
						description: 'List the teams that aren\'t archived',
					},
					{
						name: 'Purge Data',
						value: 'purge',
						action: 'Purge an archived team',
						description:
							'Permanently delete what an archived team\'s research found. Rows in your Lead Lists in Raven stay.',
					},
					{
						name: 'Set State',
						value: 'setState',
						action: 'Change the state of a team',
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
						action: 'Get the account and its balance',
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
				placeholder: 'https://acme.example',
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
						description: 'Optional style, tone, or CTA instructions',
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
				placeholder: 'Independent Shopify agencies in Texas with 2-25 people that publish a studio contact email.',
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
				displayName: 'Team ID',
				name: 'teamId',
				type: 'string',
				required: true,
				default: '',
				displayOptions: {
					show: {
						resource: ['team'],
						operation: ['get', 'approvePlan', 'setState', 'purge'],
					},
				},
				description: 'UUID of the Raven research team',
			},
			{
				displayName: 'Wait Seconds (Long-Poll)',
				name: 'waitSeconds',
				type: 'number',
				typeOptions: { minValue: 0, maxValue: 55 },
				default: 0,
				displayOptions: { show: { resource: ['team'], operation: ['get'] } },
				description: 'Seconds (0-55) to wait for a status, plan, or lead count change before returning',
			},
			{
				displayName: 'Wait For',
				name: 'waitFor',
				type: 'options',
				required: true,
				options: [
					{ name: 'Status Change', value: 'status' },
					{ name: 'Plan Ready', value: 'plan' },
					{ name: 'New Leads', value: 'leads' },
				],
				default: 'status',
				displayOptions: { show: { resource: ['team'], operation: ['get'] } },
			},
			{
				displayName: 'Plan Version',
				name: 'planVersion',
				type: 'number',
				typeOptions: { minValue: 0 },
				default: 0,
				displayOptions: { show: { resource: ['team'], operation: ['approvePlan'] } },
				description: 'The version of the plan you read, so a newer one isn\'t approved unseen. 0 approves the current one.',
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
				default: 'archive',
				displayOptions: { show: { resource: ['team'], operation: ['setState'] } },
			},

			// === Lead Get Many fields ===
			{
				displayName: 'Team ID',
				name: 'leadsTeamId',
				type: 'string',
				default: '',
				displayOptions: { show: { resource: ['lead'], operation: ['getMany'] } },
				description: 'Filter leads by Team ID (provide Team ID or Lead List ID)',
			},
			{
				displayName: 'Lead List ID',
				name: 'leadsListId',
				type: 'string',
				default: '',
				displayOptions: { show: { resource: ['lead'], operation: ['getMany'] } },
				description: 'Filter leads by Lead List ID',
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
				displayName: 'Wait Seconds (Long-Poll)',
				name: 'leadsWaitSeconds',
				type: 'number',
				typeOptions: { minValue: 0, maxValue: 55 },
				default: 0,
				displayOptions: { show: { resource: ['lead'], operation: ['getMany'] } },
				description: 'Seconds (0-55) to wait for new leads when none are ready yet',
			},
		],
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

		for (let i = 0; i < items.length; i++) {
			try {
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
					const res = await apiCall(i, 'POST', '/v1/outreach/draft', body);
					returnData.push({ json: res, pairedItem: { item: i } });
				} else if (resource === 'email' && operation === 'find') {
					const rawUrl = String(this.getNodeParameter('url', i) ?? '').trim();
					if (!rawUrl) {
						throw new NodeOperationError(this.getNode(), 'Website URL is required.', { itemIndex: i });
					}
					const res = await apiCall(i, 'POST', '/v1/email/find', { url: rawUrl });
					returnData.push({ json: res, pairedItem: { item: i } });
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
						returnData.push({ json: res, pairedItem: { item: i } });
					} else if (operation === 'get') {
						const teamId = String(this.getNodeParameter('teamId', i) ?? '').trim();
						if (!teamId) {
							throw new NodeOperationError(this.getNode(), 'Team ID is required.', { itemIndex: i });
						}
						const waitSeconds = this.getNodeParameter('waitSeconds', i, 0) as number;
						const waitFor = this.getNodeParameter('waitFor', i, 'status') as string;
						const qs: Record<string, string | number> = {};
						if (waitSeconds > 0) {
							qs.wait = Math.min(Math.round(waitSeconds), 55);
							qs.wait_for = waitFor;
						}
						const res = await apiCall(i, 'GET', `/v1/teams/${encodeURIComponent(teamId)}`, undefined, qs);
						returnData.push({
							json: { ...res, still_working: teamStillWorking(res) },
							pairedItem: { item: i },
						});
					} else if (operation === 'list') {
						const res = await apiCall(i, 'GET', '/v1/teams');
						const teams = Array.isArray(res.teams) ? (res.teams as IDataObject[]) : [];
						for (const team of teams) {
							returnData.push({ json: team, pairedItem: { item: i } });
						}
					} else if (operation === 'approvePlan') {
						const teamId = String(this.getNodeParameter('teamId', i) ?? '').trim();
						if (!teamId) {
							throw new NodeOperationError(this.getNode(), 'Team ID is required.', { itemIndex: i });
						}
						const version = this.getNodeParameter('planVersion', i) as number;
						const res = await apiCall(i, 'POST', `/v1/teams/${encodeURIComponent(teamId)}/plan/approve`, {
							version: Math.round(version),
						});
						returnData.push({ json: res, pairedItem: { item: i } });
					} else if (operation === 'setState') {
						const teamId = String(this.getNodeParameter('teamId', i) ?? '').trim();
						if (!teamId) {
							throw new NodeOperationError(this.getNode(), 'Team ID is required.', { itemIndex: i });
						}
						const action = this.getNodeParameter('teamAction', i) as string;
						const res = await apiCall(i, 'POST', `/v1/teams/${encodeURIComponent(teamId)}/${action}`);
						returnData.push({ json: res, pairedItem: { item: i } });
					} else if (operation === 'purge') {
						const teamId = String(this.getNodeParameter('teamId', i) ?? '').trim();
						if (!teamId) {
							throw new NodeOperationError(this.getNode(), 'Team ID is required.', { itemIndex: i });
						}
						const res = await apiCall(i, 'POST', `/v1/teams/${encodeURIComponent(teamId)}/purge`);
						returnData.push({ json: res, pairedItem: { item: i } });
					}
				} else if (resource === 'lead' && operation === 'getMany') {
					const teamId = String(this.getNodeParameter('leadsTeamId', i, '') ?? '').trim();
					const listId = String(this.getNodeParameter('leadsListId', i, '') ?? '').trim();
					if (!teamId && !listId) {
						throw new NodeOperationError(this.getNode(), 'Provide either Team ID or Lead List ID.', {
							itemIndex: i,
						});
					}
					const returnAll = this.getNodeParameter('returnAll', i, true) as boolean;
					const waitSeconds = this.getNodeParameter('leadsWaitSeconds', i, 0) as number;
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
							returnData.push({ json: lead, pairedItem: { item: i } });
						}
						cursor = typeof res.next_cursor === 'string' ? res.next_cursor : '';
						page++;
					} while (returnAll && cursor && page < 100);
				} else if (resource === 'account' && operation === 'get') {
					const res = await apiCall(i, 'GET', '/v1/account');
					returnData.push({ json: res, pairedItem: { item: i } });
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
