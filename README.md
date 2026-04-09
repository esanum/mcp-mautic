# mcp-mautic

A comprehensive [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server for the [Mautic](https://www.mautic.org/) marketing automation API.

## Features

- **203 tools** covering the full Mautic REST API
- OAuth2 client-credentials authentication with automatic token refresh
- Covers: Contacts, Companies, Segments, Campaigns, Emails, Forms, Pages, Assets, Points, Stages, Tags, Notes, Webhooks, Reports, Stats, Users, Roles, Dynamic Content, Focus Items, SMS, Notifications, and more
- Campaign import/export with ZIP packaging
- CSV contact import
- GDPR-compliant contact erasure and DNC management
- Batch operations for contacts and segments
- Stats API with advanced filtering

## Requirements

- Node.js >= 18
- A Mautic instance with OAuth2 API credentials (client credentials grant)

## Installation

```bash
git clone https://github.com/esanum/mcp-mautic.git
cd mcp-mautic
npm install
```

## Configuration

Set the following environment variables:

| Variable | Description |
|---|---|
| `MAUTIC_BASE_URL` | Your Mautic instance URL (e.g. `https://mautic.example.com`) |
| `MAUTIC_CLIENT_ID` | OAuth2 client ID |
| `MAUTIC_CLIENT_SECRET` | OAuth2 client secret |
| `MAUTIC_TOKEN_URL` | *(optional)* Token endpoint, defaults to `${MAUTIC_BASE_URL}/oauth/v2/token` |

### Setting up OAuth2 in Mautic

1. Go to **Settings > API Credentials** in your Mautic instance
2. Create a new **OAuth 2** credential
3. Set the **Grant Type** to `Client Credentials`
4. Copy the Client ID and Client Secret

## Usage with Claude Desktop

Add to your `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "mautic": {
      "command": "node",
      "args": ["/path/to/mcp-mautic/server.js"],
      "env": {
        "MAUTIC_BASE_URL": "https://mautic.example.com",
        "MAUTIC_CLIENT_ID": "your_client_id",
        "MAUTIC_CLIENT_SECRET": "your_client_secret"
      }
    }
  }
}
```

## Tool Categories

| Category | Tools | Examples |
|---|---|---|
| **Contacts** | 25+ | list, get, create, update, delete, merge, batch ops, GDPR erase |
| **Segments** | 8+ | list, get, create, update, delete, membership, batch add/remove |
| **Campaigns** | 12+ | list, get, create, update, delete, clone, import/export, events |
| **Emails** | 12+ | list, get, create, update, delete, send to contact/segment, stats |
| **Forms** | 10+ | list, get, create, update, delete, submissions, fields, actions |
| **Companies** | 8+ | list, get, create, update, delete, contacts, fields |
| **Pages** | 6+ | list, get, create, update, delete, hit stats |
| **Assets** | 6+ | list, get, create, update, delete, download stats |
| **Points** | 10+ | actions, triggers, groups, add/subtract, change log |
| **Stages** | 6+ | list, get, create, update, add/remove contacts |
| **Tags** | 5 | list, get, create, update, delete |
| **Notes** | 5 | list, get, create, update, delete |
| **Reports** | 3 | list, get report, get report data |
| **Stats** | 3 | list tables, get columns, query stats |
| **Users & Roles** | 8+ | list, get, create, update, delete, permissions |
| **Webhooks** | 6+ | list, get, create, update, delete, triggers, logs |
| **Dynamic Content** | 5+ | list, get, create, update, delete, stats |
| **Focus Items** | 5+ | list, get, create, update, delete, stats |
| **SMS** | 5+ | list, get, create, update, send, stats |
| **Notifications** | 5+ | list, get, create, update, send, stats |
| **Dashboard** | 2 | get data, get data by type |
| **Categories** | 5 | list, get, create, update, delete |
| **Files** | 3 | list, create, delete |
| **Audit Log** | 1 | get audit log entries |

## License

ISC
