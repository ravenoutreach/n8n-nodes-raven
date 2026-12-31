# Raven for n8n

The official [n8n](https://n8n.io) node for [Raven](https://ravenoutreach.com). Use it in a workflow to:

- find the email address a company publishes on its website (free)
- write a first message to a company from what its website says
- have a team of AI agents find customers for you, and collect the leads

[Installation](#installation) · [Credentials](#credentials) · [Operations](#operations) · [Templates](#templates) · [What it costs](#what-it-costs) · [Resources](#resources)

## Installation

In n8n, open **Settings > Community nodes**, choose **Install**, and enter:

```
@ravenoutreach/n8n-nodes-raven
```

More in n8n's guide to [installing community nodes](https://docs.n8n.io/integrations/community-nodes/installation/).

## Credentials

1. Sign up at [ravenoutreach.com](https://ravenoutreach.com) and make a key under [API keys](https://ravenoutreach.com/app/keys).
2. In n8n, add a **Raven API** credential and paste the key. Leave **API Base URL** as it is.

n8n checks the key when you save it.

## Operations

| Resource | Operation | What it does |
| --- | --- | --- |
| Email | Find | Finds the email a website publishes and the page it's on, and checks that it can get mail. Free, up to your plan's daily number of checks. |
| Outreach Message | Draft Message | Reads a website and writes an email, LinkedIn message or contact form note. It can also find the published email (in `contact`) and say whether the company fits (in `matches`). |
| Research Team | Create | Starts a team that finds leads from a brief, within a budget. |
| | Get | Shows a team's status and progress. `still_working` says whether waiting longer can bring more leads. |
| | Get Many | Lists your teams. |
| | Approve Plan | Approves the plan a team proposed. Only for teams that ask first. |
| | Set State | Pauses, resumes or archives a team. |
| | Purge Data | Permanently deletes what an archived team's research found. Rows in your Lead Lists in Raven stay. |
| Lead | Get Many | Gets the leads of a team, or of one of its lists. |
| Account | Get Balance | Shows your plan, the funds left, and whether your team can work now. |

Each answer holds the most useful fields. Turn **Simplify** off to get everything Raven returns, such as a team's plan or a lead's phone number and country.

### Waiting for a team

A team usually has its first leads within minutes and can take an hour or more to reach its number. So don't wait for it in one step:

1. **Create** the team.
2. **Wait** 10 minutes, with n8n's Wait node.
3. **Get** the team. If `still_working` is true, go back to the Wait node.
4. When it's false, **Get Many** leads, then archive the team.

The weekly templates below are built this way.

### People you already have

Paste emails and websites under **Team Options > Exclude Emails** and **Exclude Domains**, and the team leaves them out. Emails are hashed inside n8n, and only the hashes are sent to Raven.

### As a tool for an AI agent

Connect the Raven node to n8n's **AI Agent** as a tool. Older self-hosted versions of n8n need `N8N_COMMUNITY_PACKAGES_ALLOW_TOOL_USAGE=true` for that.

## Templates

Import any of these with **Import from file**. Each has a note with its setup.

| Template | What it does |
| --- | --- |
| [Research new signups](templates/01-research-new-signups-to-slack.json) | Researches the company behind each signup and posts good fits to Slack |
| [Research a sheet of websites](templates/02-google-sheet-website-research.json) | Fit, published email and first message for each website in a Google Sheet |
| [Agency partners every week](templates/03-weekly-agency-partners.json) | A team finds new agencies each week and adds them to a Google Sheet |
| [Podcasts and newsletters](templates/04-podcast-newsletter-sponsors.json) | Fill in a form, and a team finds places to sponsor |
| [AI agent](templates/05-ai-agent-company-research.json) | A chat that finds emails and writes first messages |
| [New HubSpot companies](templates/06-hubspot-new-company-research.json) | Researches each new company and adds a task with a first message |
| [Leads to Instantly](templates/07-send-leads-to-instantly.json) | Adds a team's leads to an Instantly campaign |
| [Integration partners](templates/08-integration-partners.json) | Fill in a form, and a team finds products to partner with |
| [Local businesses every week](templates/09-weekly-local-businesses.json) | A team finds new local businesses each week and adds them to a Google Sheet |
| [Emails for a sheet of websites](templates/10-google-sheet-email-finder.json) | The published email of each website in a Google Sheet. Free. |

## What it costs

Finding published emails, looking up teams and collecting leads are free. Writing messages and the work of a team take your Raven team's time, which is paid from your funds or on your monthly plan. **Budget (USD)** is the most a team's work may come to in all; the team stops there. See [Billing](https://ravenoutreach.com/docs/billing).

## Compatibility

Tested with n8n 2.50.

## Resources

- [Raven's documentation](https://ravenoutreach.com/docs/integrations)
- [n8n's community nodes documentation](https://docs.n8n.io/integrations/community-nodes/)
- Questions: support@ravenoutreach.com

## Development

```sh
npm install
npm run lint
npm test
npm run dev   # n8n on your computer, with this node in it
```

## License

[MIT](LICENSE)
