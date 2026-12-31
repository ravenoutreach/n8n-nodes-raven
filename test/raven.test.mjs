// Tests of what the package ships: run them with npm test, which builds first.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const pkg = require('../package.json');
const { Raven } = require('../dist/nodes/Raven/Raven.node.js');
const { RavenApi } = require('../dist/credentials/RavenApi.credentials.js');
const helpers = require('../dist/nodes/Raven/helpers.js');

const ok = (body) => ({ statusCode: 200, headers: {}, body });
const refused = (statusCode, error) => ({ statusCode, headers: {}, body: { type: 'ErrorResponse', error } });

/** Runs the node on one item, answering its requests from responses, in order. */
async function run(params, responses, { continueOnFail = false } = {}) {
	const calls = [];
	const queue = [...responses];
	const out = await new Raven().execute.call({
		getInputData: () => [{ json: {} }],
		getCredentials: async () => ({ apiKey: 'rvn_live_test', baseUrl: 'https://api.ravenoutreach.com/' }),
		getNodeParameter: (name, _index, fallback) => (name in params ? params[name] : fallback),
		continueOnFail: () => continueOnFail,
		getNode: () => ({ name: 'Raven', type: 'raven', typeVersion: 1, position: [0, 0], parameters: {} }),
		helpers: {
			httpRequestWithAuthentication: async (credential, options) => {
				assert.equal(credential, 'ravenApi');
				calls.push(options);
				return queue.shift() ?? ok({});
			},
		},
	});
	return { calls, items: out[0].map((item) => item.json) };
}

const createTeam = {
	resource: 'team',
	operation: 'create',
	brief: 'Independent Shopify agencies in Texas',
	product: 'QA software',
	budgetUsd: 5,
	targetLeads: 20,
	unattended: true,
	teamOptions: {},
};

describe('creating a team', () => {
	it('sends the budget and the number of leads that limit its work', async () => {
		const { calls } = await run({ ...createTeam, teamOptions: { dailyHours: 2, maxLeadsPerDomain: 1, name: 'Weekly' } }, [ok({ id: 't1' })]);
		assert.equal(calls[0].url, 'https://api.ravenoutreach.com/v1/teams');
		assert.deepEqual(calls[0].body, {
			brief: 'Independent Shopify agencies in Texas',
			product: 'QA software',
			name: 'Weekly',
			budget_usd: 5,
			target_leads: 20,
			daily_hours: 2,
			unattended: true,
			max_leads_per_domain: 1,
		});
	});

	it('hashes emails before they leave n8n', async () => {
		const { calls } = await run({ ...createTeam, teamOptions: { excludeEmails: `Maya@Acme.Example\n${'a'.repeat(64)}, maya@acme.example` } }, [ok({ id: 't1' })]);
		assert.deepEqual(calls[0].body.exclude_email_hashes, [helpers.hashEmail('maya@acme.example'), 'a'.repeat(16)]);
		assert.ok(!JSON.stringify(calls[0].body).includes('acme.example'));
	});

	it('sends long lists of people and companies to leave out in several requests', async () => {
		const hashes = Array.from({ length: 20_005 }, (_, i) => i.toString(16).padStart(16, '0'));
		const domains = Array.from({ length: 2_001 }, (_, i) => `d${i}.example`);
		const { calls } = await run(
			{ ...createTeam, teamOptions: { excludeEmails: hashes.join('\n'), excludeDomains: domains.join('\n'), idempotencyKey: 'run-1' } },
			[ok({ id: 't1' }), ok({})],
		);
		assert.equal(calls.length, 2);
		assert.equal(calls[0].body.exclude_email_hashes.length, 20_000);
		assert.equal(calls[0].body.exclude_domains.length, 2_000);
		assert.equal(calls[0].headers['Idempotency-Key'], 'run-1');
		assert.equal(calls[1].url, 'https://api.ravenoutreach.com/v1/teams/t1/exclusions');
		assert.deepEqual(calls[1].body, { exclude_email_hashes: hashes.slice(20_000), exclude_domains: ['d2000.example'] });
	});
});

describe('following a team', () => {
	it('says whether it is still working', async () => {
		for (const [team, want] of [
			[{ status: 'planning' }, true],
			[{ status: 'running' }, true],
			[{ status: 'running', waiting_on_you: 'teammate_question' }, true],
			[{ status: 'budget_paused' }, true], // today's hours are used; it goes on at midnight
			[{ status: 'planning', waiting_on_you: 'answers' }, false],
			[{ status: 'awaiting_approval', waiting_on_you: 'plan_approval' }, false],
			[{ status: 'paused', waiting_on_you: 'budget' }, false],
			[{ status: 'out_of_credits' }, false],
			[{ status: 'completed' }, false],
			[{ status: 'archived' }, false],
		]) {
			const { items } = await run({ resource: 'team', operation: 'get', teamId: 't1' }, [ok(team)]);
			assert.equal(items[0].still_working, want, JSON.stringify(team));
		}
	});

	it('waits for a change only when asked to', async () => {
		const get = { resource: 'team', operation: 'get', teamId: 't1' };
		const at = async (getOptions) => (await run({ ...get, getOptions }, [ok({})])).calls[0].qs;
		assert.equal(await at({}), undefined);
		assert.deepEqual(await at({ waitSeconds: 90, waitFor: 'plan' }), { wait: 55, wait_for: 'plan' });
	});

	it('offers teams by name, archived ones last', async () => {
		const teams = [
			{ id: 't1', name: 'Tailors', status: 'archived' },
			{ id: 't2', name: 'Agencies in Texas', status: 'running' },
			{ id: 't3', name: 'Agencies in Ohio', status: 'archived' },
		];
		const search = (filter) => new Raven().methods.listSearch.searchTeams.call(
			{ getCredentials: async () => ({}), helpers: { httpRequestWithAuthentication: async () => ({ teams }) } }, filter);
		assert.deepEqual((await search()).results.map((r) => r.value), ['t2', 't1', 't3']);
		assert.deepEqual((await search('agencies')).results, [
			{ name: 'Agencies in Texas', value: 't2' },
			{ name: 'Agencies in Ohio (archived)', value: 't3' },
		]);
	});

	it('archives and purges', async () => {
		const archived = await run({ resource: 'team', operation: 'setState', teamId: 't1', teamAction: 'archive' }, [ok({ status: 'archived' })]);
		assert.equal(archived.calls[0].url, 'https://api.ravenoutreach.com/v1/teams/t1/archive');
		const purged = await run({ resource: 'team', operation: 'purge', teamId: 't1' }, [ok({ deleted: { leads: 12 } })]);
		assert.equal(purged.calls[0].url, 'https://api.ravenoutreach.com/v1/teams/t1/purge');
		assert.deepEqual(purged.items, [{ deleted: true }]);
	});
});

describe('websites and leads', () => {
	it('drafts a message and finds an email', async () => {
		const draft = await run(
			{ resource: 'outreach', operation: 'draft', url: ' acme.example ', outreachProduct: 'QA software', outreachChannel: 'email', findEmail: true, outreachOptions: { brief: 'Agencies' } },
			[ok({ $schema: 'https://api.ravenoutreach.com/v1/schemas/OutreachDraft.json', status: 'ready', contact: { email: 'maya@acme.example' } })],
		);
		assert.equal(draft.calls[0].url, 'https://api.ravenoutreach.com/v1/outreach/draft');
		assert.deepEqual(draft.calls[0].body, { url: 'acme.example', product: 'QA software', channel: 'email', brief: 'Agencies', find_email: true });
		assert.deepEqual(draft.items, [{ status: 'ready', contact: { email: 'maya@acme.example' } }]);

		const email = await run({ resource: 'email', operation: 'find', url: 'acme.example' }, [ok({ status: 'verified', email: 'maya@acme.example' })]);
		assert.equal(email.calls[0].url, 'https://api.ravenoutreach.com/v1/email/find');
		assert.equal(email.items[0].email, 'maya@acme.example');
	});

	it('gets every page of leads, and waits only for the first', async () => {
		const { calls, items } = await run({ resource: 'lead', operation: 'getMany', leadsTeamId: 't1', returnAll: true, leadOptions: { waitSeconds: 90 } }, [
			ok({ leads: [{ id: 'l1' }], next_cursor: 'c2' }),
			ok({ leads: [{ id: 'l2' }] }),
		]);
		assert.deepEqual(calls.map((c) => c.qs), [
			{ team_id: 't1', limit: 200, wait: 55 },
			{ team_id: 't1', limit: 200, cursor: 'c2' },
		]);
		assert.deepEqual(items.map((l) => l.id), ['l1', 'l2']);
	});
});

describe('Simplify', () => {
	const find = { resource: 'email', operation: 'find', url: 'acme.example' };
	const answer = { status: 'verified', email: 'maya@acme.example', pages_crawled: 6, compliance: ['robots_txt_honored'] };

	it('keeps the useful fields, and everything when turned off', async () => {
		assert.deepEqual((await run(find, [ok(answer)])).items, [{ status: 'verified', email: 'maya@acme.example' }]);
		assert.deepEqual((await run({ ...find, simplify: false }, [ok(answer)])).items, [answer]);
	});

	it('returns at most 10 fields', () => {
		const every = new Proxy({}, { get: () => 1 });
		for (const kind of ['account', 'email', 'lead', 'outreach', 'team']) {
			assert.ok(Object.keys(helpers.simplify(kind, every)).length <= 10, kind);
		}
	});
});

describe('when something goes wrong', () => {
	const noFunds = { code: 'FUNDS_EMPTY', detail: 'your funds are used', meta: { fix: 'add funds at https://ravenoutreach.com/app/billing' } };

	it("gives Raven's own words and how to fix it", async () => {
		await assert.rejects(run(createTeam, [refused(402, noFunds)]), (error) => {
			assert.equal(error.message, 'FUNDS_EMPTY: your funds are used');
			assert.equal(error.description, 'add funds at https://ravenoutreach.com/app/billing');
			assert.equal(error.httpCode, '402');
			return true;
		});
		const { items } = await run(createTeam, [refused(402, noFunds)], { continueOnFail: true });
		assert.deepEqual(items, [{ error: 'FUNDS_EMPTY: your funds are used' }]);
	});

	it('asks again when Raven says to wait a moment, but not for a daily limit', async () => {
		const limited = (seconds) => refused(429, { code: 'RATE_LIMITED', detail: 'too many', meta: { retry_after_seconds: seconds } });
		const find = { resource: 'email', operation: 'find', url: 'acme.example' };
		const { calls, items } = await run(find, [limited(0.01), ok({ status: 'verified' })]);
		assert.equal(calls.length, 2);
		assert.equal(items[0].status, 'verified');
		await assert.rejects(run(find, [limited(3600), ok({})]), /RATE_LIMITED/);
	});

	it('asks for what is missing before it sends anything', async () => {
		const { calls, items } = await run({ resource: 'email', operation: 'find', url: '  ' }, [], { continueOnFail: true });
		assert.equal(calls.length, 0);
		assert.equal(items[0].error, 'Website URL is required.');
	});
});

describe('templates', () => {
	const dir = new URL('../templates/', import.meta.url);
	const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
	const properties = new Raven().description.properties;

	it('are all in the README', () => {
		const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
		assert.equal(files.length, 10);
		for (const file of files) assert.ok(readme.includes(`(templates/${file})`), file);
	});

	for (const file of files) {
		it(file, () => {
			const text = readFileSync(new URL(file, dir), 'utf8');
			assert.ok(!text.includes('rvn_live_'), 'holds an API key');
			const { nodes, connections } = JSON.parse(text);
			const names = new Set(nodes.map((n) => n.name));
			for (const [from, outputs] of Object.entries(connections)) {
				assert.ok(names.has(from), `no step ${from}`);
				for (const to of Object.values(outputs).flat(2)) assert.ok(names.has(to.node), `no step ${to.node}`);
			}
			for (const [, name] of text.matchAll(/\$\('([^']+)'\)/g)) assert.ok(names.has(name), `an expression names ${name}`);

			const raven = nodes.filter((n) => n.type.startsWith(`${pkg.name}.raven`));
			assert.ok(raven.length > 0, 'no Raven step');
			for (const { name, parameters } of raven) {
				// Every field has to be one the operation shows, or n8n drops it.
				for (const field of Object.keys(parameters)) {
					if (['descriptionType', 'toolDescription'].includes(field)) continue; // n8n's own, on tools
					const shown = properties.filter((p) => p.name === field).some((p) =>
						Object.entries(p.displayOptions?.show ?? {}).every(([key, values]) => values.includes(parameters[key])) &&
						!Object.entries(p.displayOptions?.hide ?? {}).some(([key, values]) => values.includes(parameters[key])));
					assert.ok(shown, `${name}: ${field} isn't a field of ${parameters.resource} ${parameters.operation}`);
				}
				for (const p of properties.filter((q) => q.type === 'resourceLocator' && q.name in parameters)) {
					assert.equal(parameters[p.name].__rl, true, `${name}: ${p.name} isn't in the form n8n saves`);
				}
				for (const p of properties.filter((q) => q.type === 'collection' && parameters[q.name])) {
					for (const option of Object.keys(parameters[p.name])) assert.ok(p.options.some((o) => o.name === option), `${name}: no option ${option}`);
				}
			}
		});
	}
});

it('is a package n8n can load', () => {
	assert.ok(pkg.keywords.includes('n8n-community-node-package'));
	assert.equal(pkg.dependencies, undefined);
	assert.equal(new Raven().description.usableAsTool, true);
	assert.equal(new Raven().description.credentials[0].name, new RavenApi().name);
	assert.equal(new RavenApi().test.request.url, '/v1/account');
	assert.equal(helpers.normalizeBaseUrl('https://api.ravenoutreach.com///'), 'https://api.ravenoutreach.com');
	assert.equal(helpers.normalizeDomain('https://www.Acme.Example/contact'), 'acme.example');
});
