import { createHash } from 'crypto';
import type { IDataObject } from 'n8n-workflow';

/** The most exclusions Raven takes in one request; more go in further ones. */
export const INLINE_MAX_EMAIL_HASHES = 20_000;
export const INLINE_MAX_DOMAINS = 2_000;
/** How many characters of a hash Raven compares. */
const EMAIL_HASH_LENGTH = 16;

export interface OutreachDraftParams {
	url: string;
	product?: string;
	channel?: string;
	tone?: string;
	brief?: string;
	findEmail?: boolean;
}

export interface CreateTeamParams {
	brief: string;
	product?: string;
	budgetUsd?: number;
	targetLeads?: number;
	name?: string;
	dailyHours?: number;
	researchers?: number;
	unattended?: boolean;
	leaseSeconds?: number;
	maxLeadsPerDomain?: number;
	excludeEmails?: string;
	excludeDomains?: string;
}

export interface ExclusionChunks {
	inlineHashes: string[];
	extraHashChunks: string[][];
	inlineDomains: string[];
	extraDomainChunks: string[][];
}

export function normalizeBaseUrl(raw: string): string {
	const trimmed = (raw || 'https://api.ravenoutreach.com').trim();
	return trimmed.replace(/\/+$/, '');
}

export function hashEmail(email: string): string {
	return createHash('sha256')
		.update(email.trim().toLowerCase())
		.digest('hex')
		.slice(0, EMAIL_HASH_LENGTH);
}

export function parseCsvOrLines(raw?: string): string[] {
	if (!raw) return [];
	return raw
		.split(/[\n,;]+/)
		.map((s) => s.trim())
		.filter(Boolean);
}

export function normalizeDomain(raw: string): string {
	let s = raw.trim().toLowerCase();
	s = s.replace(/^https?:\/\//, '');
	s = s.split('/')[0] ?? '';
	s = s.replace(/^www\./, '').replace(/^@/, '').replace(/\.$/, '');
	return s;
}

export function chunkArray<T>(items: T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) {
		out.push(items.slice(i, i + size));
	}
	return out;
}

export function splitExclusions(excludeEmails?: string, excludeDomains?: string): ExclusionChunks {
	const hash = /^[0-9a-f]{16,64}$/i;
	const hashes = Array.from(
		new Set(
			parseCsvOrLines(excludeEmails).map((e) => (hash.test(e) ? e.toLowerCase().slice(0, EMAIL_HASH_LENGTH) : hashEmail(e))),
		),
	);
	const domains = Array.from(
		new Set(parseCsvOrLines(excludeDomains).map(normalizeDomain).filter(Boolean)),
	);
	return {
		inlineHashes: hashes.slice(0, INLINE_MAX_EMAIL_HASHES),
		extraHashChunks: chunkArray(hashes.slice(INLINE_MAX_EMAIL_HASHES), INLINE_MAX_EMAIL_HASHES),
		inlineDomains: domains.slice(0, INLINE_MAX_DOMAINS),
		extraDomainChunks: chunkArray(domains.slice(INLINE_MAX_DOMAINS), INLINE_MAX_DOMAINS),
	};
}

export function buildOutreachDraftBody(params: OutreachDraftParams): Record<string, unknown> {
	const body: Record<string, unknown> = {
		url: params.url.trim(),
	};
	if (params.product?.trim()) body.product = params.product.trim();
	if (params.channel?.trim()) body.channel = params.channel.trim();
	if (params.tone?.trim()) body.tone = params.tone.trim();
	if (params.brief?.trim()) body.brief = params.brief.trim();
	if (params.findEmail) body.find_email = true;
	return body;
}

export function buildCreateTeamBody(params: CreateTeamParams): {
	body: Record<string, unknown>;
	extraHashChunks: string[][];
	extraDomainChunks: string[][];
} {
	const body: Record<string, unknown> = {
		brief: params.brief.trim(),
	};
	if (params.product?.trim()) body.product = params.product.trim();
	if (params.name?.trim()) body.name = params.name.trim();
	if (typeof params.budgetUsd === 'number' && params.budgetUsd > 0) {
		body.budget_usd = params.budgetUsd;
	}
	if (typeof params.targetLeads === 'number' && params.targetLeads > 0) {
		body.target_leads = Math.round(params.targetLeads);
	}
	if (typeof params.dailyHours === 'number' && params.dailyHours > 0) {
		body.daily_hours = params.dailyHours;
	}
	if (typeof params.researchers === 'number' && params.researchers > 0) {
		body.researchers = Math.round(params.researchers);
	}
	if (params.unattended) body.unattended = true;
	if (typeof params.leaseSeconds === 'number' && params.leaseSeconds > 0) {
		body.lease_seconds = Math.round(params.leaseSeconds);
	}
	if (typeof params.maxLeadsPerDomain === 'number' && params.maxLeadsPerDomain > 0) {
		body.max_leads_per_domain = Math.round(params.maxLeadsPerDomain);
	}

	const excl = splitExclusions(params.excludeEmails, params.excludeDomains);
	if (excl.inlineHashes.length > 0) {
		body.exclude_email_hashes = excl.inlineHashes;
	}
	if (excl.inlineDomains.length > 0) {
		body.exclude_domains = excl.inlineDomains;
	}

	return {
		body,
		extraHashChunks: excl.extraHashChunks,
		extraDomainChunks: excl.extraDomainChunks,
	};
}

export function buildLeadsQuery(opts: {
	teamId?: string;
	listId?: string;
	limit?: number;
	waitSeconds?: number;
	cursor?: string;
}): Record<string, string | number> {
	const qs: Record<string, string | number> = {};
	if (opts.teamId?.trim()) qs.team_id = opts.teamId.trim();
	if (opts.listId?.trim()) qs.list_id = opts.listId.trim();
	if (typeof opts.limit === 'number' && opts.limit > 0) {
		qs.limit = Math.min(Math.round(opts.limit), 200);
	}
	if (typeof opts.waitSeconds === 'number' && opts.waitSeconds > 0) {
		qs.wait = Math.min(Math.round(opts.waitSeconds), 55);
	}
	if (opts.cursor?.trim()) qs.cursor = opts.cursor.trim();
	return qs;
}

/**
 * Whether a team is still finding leads by itself. When it isn't, waiting
 * longer brings no more: it reached its target or its budget, or it needs you.
 */
export function teamStillWorking(team: { status?: unknown; waiting_on_you?: unknown }): boolean {
	// budget_paused: today's hours are used, and it goes on at midnight.
	const working = ['planning', 'running', 'budget_paused'].includes(String(team.status ?? ''));
	return working && team.waiting_on_you !== 'answers';
}

/** The fields Simplify keeps, the most used ones first: at most 10 of each. */
const SIMPLE_FIELDS = {
	account: ['id', 'name', 'can_work', 'funds_usd', 'pays_with', 'plan', 'month', 'billing_url'],
	email: ['status', 'email', 'email_type', 'website', 'source_url', 'evidence_excerpt', 'phone', 'country', 'reason'],
	lead: ['id', 'email', 'first_name', 'last_name', 'title', 'company', 'website', 'opening_line', 'fit_reason', 'source_url'],
	outreach: ['status', 'subject', 'message', 'contact', 'company', 'website', 'summary', 'matches', 'fit_reason', 'reason'],
	team: ['id', 'name', 'status', 'still_working', 'waiting_on_you', 'next_action', 'leads_verified', 'target_leads', 'used_usd', 'budget_usd'],
};

export function simplify(kind: keyof typeof SIMPLE_FIELDS, data: IDataObject): IDataObject {
	const out: IDataObject = {};
	for (const field of SIMPLE_FIELDS[kind]) {
		if (data[field] !== undefined) out[field] = data[field];
	}
	return out;
}

/** The teams to pick from, those that aren't archived first. */
export function teamChoices(teams: unknown, filter = ''): Array<{ name: string; value: string }> {
	const wanted = filter.trim().toLowerCase();
	const archived = (team: IDataObject) => team.status === 'archived';
	return (Array.isArray(teams) ? (teams as IDataObject[]) : [])
		.filter((team) => String(team.name ?? '').toLowerCase().includes(wanted))
		.sort((a, b) => Number(archived(a)) - Number(archived(b)))
		.map((team) => ({
			name: `${String(team.name || team.id)}${archived(team) ? ' (archived)' : ''}`,
			value: String(team.id),
		}));
}

interface RavenError {
	code?: string;
	detail?: string;
	meta?: {
		fix?: string;
		retry_after_seconds?: number;
	};
}

/** The error in one of Raven's answers, if it holds one. */
export function ravenError(body: unknown): RavenError | undefined {
	let parsed = body;
	if (typeof body === 'string') {
		try {
			parsed = JSON.parse(body);
		} catch {
			return undefined;
		}
	}
	const error = (parsed as { error?: RavenError } | null | undefined)?.error;
	return error?.code || error?.detail ? error : undefined;
}

/** What went wrong, in Raven's own words, and how to fix it. */
export function describeError(statusCode: number, body: unknown): { message: string; description: string } {
	const error = ravenError(body);
	if (!error) {
		return {
			message: `Raven answered with HTTP ${statusCode}`,
			description: 'Check the API Base URL in the Raven credential, then try again in a minute.',
		};
	}
	return {
		message: [error.code, error.detail].filter(Boolean).join(': '),
		description: error.meta?.fix ?? '',
	};
}

/** Seconds to wait before asking again, or 0 when waiting a minute wouldn't help. */
export function retryAfter(statusCode: number, body: unknown): number {
	const seconds = ravenError(body)?.meta?.retry_after_seconds ?? 0;
	return statusCode === 429 && seconds > 0 && seconds <= 60 ? seconds : 0;
}
