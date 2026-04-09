#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const baseUrl = process.env.MAUTIC_BASE_URL;
const tokenUrl = process.env.MAUTIC_TOKEN_URL || `${baseUrl}/oauth/v2/token`;
const clientId = process.env.MAUTIC_CLIENT_ID;
const clientSecret = process.env.MAUTIC_CLIENT_SECRET;

if (!baseUrl || !clientId || !clientSecret) {
  console.error("Missing MAUTIC_BASE_URL / MAUTIC_CLIENT_ID / MAUTIC_CLIENT_SECRET");
  process.exit(1);
}

let cachedToken = null;
let tokenExpiresAt = 0;

// CRC32 for ZIP file creation (import_campaign)
const crc32table = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
  crc32table[i] = c;
}
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = crc32table[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

async function getAccessToken() {
  const now = Date.now();
  if (cachedToken && now < tokenExpiresAt - 30_000) return cachedToken;

  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: clientId,
    client_secret: clientSecret,
  });

  const res = await fetch(tokenUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body,
  });

  const text = await res.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`Token response was not JSON: ${text}`);
  }

  if (!res.ok) {
    throw new Error(`Token request failed: ${res.status} ${JSON.stringify(json)}`);
  }
  if (!json.access_token) {
    throw new Error(`Token response missing access_token: ${JSON.stringify(json)}`);
  }

  cachedToken = json.access_token;
  tokenExpiresAt = now + (json.expires_in || 3600) * 1000;
  return cachedToken;
}

async function mauticRequest(path, options = {}) {
  const token = await getAccessToken();
  const url = `${baseUrl.replace(/\/$/, "")}${path}`;

  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
  });

  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }

  if (!res.ok) {
    throw new Error(`Mautic API error ${res.status}: ${JSON.stringify(data)}`);
  }
  return data;
}

function ok(data) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function fail(err) {
  return {
    content: [{ type: "text", text: `Error: ${err.message}` }],
    isError: true,
  };
}

function qs(obj) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined && value !== null && value !== "") {
      if (Array.isArray(value)) {
        for (const item of value) params.append(key, String(item));
      } else if (typeof value === "object") {
        params.set(key, JSON.stringify(value));
      } else {
        params.set(key, String(value));
      }
    }
  }
  const s = params.toString();
  return s ? `?${s}` : "";
}

/**
 * Build query string for the Stats API which uses indexed array params:
 * where[0][col]=email_id&where[0][expr]=eq&where[0][val]=5
 */
function statsQs(opts) {
  const params = new URLSearchParams();
  if (opts.start !== undefined) params.set("start", String(opts.start));
  if (opts.limit !== undefined) params.set("limit", String(opts.limit));
  if (opts.where) {
    opts.where.forEach((w, i) => {
      if (w.col) params.set(`where[${i}][col]`, w.col);
      if (w.expr) params.set(`where[${i}][expr]`, w.expr);
      if (w.val !== undefined) params.set(`where[${i}][val]`, String(w.val));
    });
  }
  if (opts.order) {
    opts.order.forEach((o, i) => {
      if (o.col) params.set(`order[${i}][col]`, o.col);
      if (o.dir) params.set(`order[${i}][dir]`, o.dir);
    });
  }
  const s = params.toString();
  return s ? `?${s}` : "";
}

function stripUndefined(obj) {
  return Object.fromEntries(
    Object.entries(obj).filter(([, v]) => v !== undefined)
  );
}

const idSchema = z.object({
  id: z.number().int().positive(),
});

const listSchema = z.object({
  search: z.string().optional(),
  limit: z.number().int().positive().optional().default(10),
  start: z.number().int().nonnegative().optional().default(0),
});

const contactListSchema = z.object({
  search: z.string().optional(),
  limit: z.number().int().positive().optional().default(10),
  start: z.number().int().nonnegative().optional().default(0),
  orderBy: z.string().optional(),
  orderByDir: z.enum(["asc", "desc"]).optional(),
  publishedOnly: z.boolean().optional(),
  minimal: z.boolean().optional(),
  where: z.any().optional(),
  order: z.any().optional(),
  select: z.array(z.string()).optional(),
});

const server = new Server(
  {
    name: "mautic-mcp",
    version: "1.6.1",
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    // ── CONTACTS ──────────────────────────────────────────────
    {
      name: "mautic_list_contacts",
      description: "List Mautic contacts with advanced filtering. Search supports Mautic's full syntax: 'email:*@example.com' (field:value), 'is:unsubscribed' / 'is:contactable' / 'is:anonymous', wildcards (*), custom field aliases, and boolean combinations. orderBy uses snake_case (e.g. last_active, date_added).",
      inputSchema: {
        type: "object",
        properties: {
          search: { type: "string" },
          limit: { type: "number", default: 10 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string" },
          orderByDir: { type: "string", enum: ["asc", "desc"] },
          publishedOnly: { type: "boolean" },
          minimal: { type: "boolean" },
          where: { type: "array" },
          order: { type: "array" },
          select: { type: "array", items: { type: "string" } },
        },
      },
    },
    {
      name: "mautic_get_contact",
      description: "Get a Mautic contact by ID",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_get_contact_by_email",
      description: "Look up a contact by exact email address",
      inputSchema: {
        type: "object",
        properties: { email: { type: "string" } },
        required: ["email"],
      },
    },
    {
      name: "mautic_list_contact_fields",
      description: "List contact fields including custom fields",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "mautic_create_contact",
      description: "Create a Mautic contact with standard or custom field aliases",
      inputSchema: {
        type: "object",
        properties: { fields: { type: "object" } },
        required: ["fields"],
      },
    },
    {
      name: "mautic_update_contact",
      description: "Update a Mautic contact with standard or custom field aliases. Set overwriteWithBlank=true to allow clearing fields by sending empty/null values (required for GDPR right-to-erasure). By default Mautic silently ignores empty values on PATCH.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          fields: { type: "object" },
          overwriteWithBlank: { type: "boolean", description: "If true, empty/null values in fields will clear the existing data (GDPR erasure). Default: false." },
        },
        required: ["id", "fields"],
      },
    },
    {
      name: "mautic_delete_contact",
      description: "Delete a Mautic contact",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_get_contact_events",
      description: "Get contact activity/timeline with event type filters. Use includeEvents to restrict to specific types: asset.download, campaign.event, campaign.event.scheduled, lead.donotcontact, email.failed, email.read, email.sent, email.click, form.submitted, lead.imported, page.hit, point.gained, stage.changed, lead.utmtagsadded, page.videohit, lead.ipadded, lead.create, lead.identified, lead.merged.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          page: { type: "number", default: 1 },
          limit: { type: "number", default: 20 },
          dateFrom: { type: "string", description: "Start date (ISO or YYYY-MM-DD)" },
          dateTo: { type: "string", description: "End date (ISO or YYYY-MM-DD)" },
          includeEvents: { type: "array", items: { type: "string" }, description: "Event types to include (e.g. email.sent, page.hit, form.submitted)" },
          excludeEvents: { type: "array", items: { type: "string" }, description: "Event types to exclude" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
        required: ["id"],
      },
    },
    {
      name: "mautic_get_bulk_activity",
      description: "Get activity events across ALL contacts (not tied to a single contact). WARNING: This endpoint is very expensive on large instances — always use dateFrom/dateTo and includeEvents filters to avoid 504 timeouts. Prefer mautic_get_contact_events for single-contact timelines. Returns paginated results.",
      inputSchema: {
        type: "object",
        properties: {
          search: { type: "string" },
          limit: { type: "number", default: 25 },
          start: { type: "number", default: 0 },
          page: { type: "number", default: 1 },
          dateFrom: { type: "string", description: "Start date (ISO or YYYY-MM-DD)" },
          dateTo: { type: "string", description: "End date (ISO or YYYY-MM-DD)" },
          includeEvents: {
            type: "array",
            items: { type: "string" },
            description: "Event types to include, e.g. ['email.read', 'email.sent', 'form.submitted', 'page.hit', 'lead.identified', 'campaign.event']",
          },
          excludeEvents: {
            type: "array",
            items: { type: "string" },
            description: "Event types to exclude",
          },
          orderBy: { type: "string", default: "timestamp", description: "Field to sort by" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_list_contact_owners",
      description: "List contact owners",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "mautic_assign_contact_owner",
      description: "Assign an owner (Mautic user) to a contact. Use mautic_list_contact_owners to discover available owner IDs.",
      inputSchema: {
        type: "object",
        properties: {
          contactId: { type: "number", description: "Contact ID" },
          ownerId: { type: "number", description: "Owner (user) ID to assign" },
        },
        required: ["contactId", "ownerId"],
      },
    },
    {
      name: "mautic_get_contact_segments",
      description: "Get segment memberships for a contact",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_get_contact_campaigns",
      description: "Get campaign memberships for a contact",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_get_contact_companies",
      description: "Get companies for a contact",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_remove_contact_utm",
      description: "Remove a specific set of UTM tags from a contact",
      inputSchema: {
        type: "object",
        properties: {
          contactId: { type: "number" },
          utmId: { type: "number", description: "The ID of the UTM tag set to remove (found in the contact's utmtags array)" },
        },
        required: ["contactId", "utmId"],
      },
    },

    // ── DO NOT CONTACT (DNC) ──────────────────────────────────
    {
      name: "mautic_add_contact_dnc",
      description: "Add a contact to the Do Not Contact list for a specific channel. Reason codes: 1=contacted manually by user, 2=unsubscribed by contact, 3=bounced. GDPR-critical for email compliance.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number", description: "Contact ID" },
          channel: { type: "string", enum: ["email", "sms", "notification"], default: "email", description: "Communication channel" },
          reason: { type: "number", enum: [1, 2, 3], default: 3, description: "1=manual, 2=unsubscribed, 3=bounced" },
          comments: { type: "string", description: "Optional reason text (e.g. 'Hard bounce', 'GDPR request')" },
        },
        required: ["id"],
      },
    },
    {
      name: "mautic_remove_contact_dnc",
      description: "Remove a contact from the Do Not Contact list, re-enabling communication on that channel.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number", description: "Contact ID" },
          channel: { type: "string", enum: ["email", "sms", "notification"], default: "email", description: "Communication channel" },
        },
        required: ["id"],
      },
    },

    // ── CONTACT FIELDS ────────────────────────────────────────
    {
      name: "mautic_list_contact_custom_fields",
      description: "List all contact custom fields with their configuration (alias, type, group, default value, options)",
      inputSchema: {
        type: "object",
        properties: {
          search: { type: "string" },
          limit: { type: "number", default: 30 },
          start: { type: "number", default: 0 },
        },
      },
    },
    {
      name: "mautic_create_contact_field",
      description: "Create a new custom contact field. Set isUniqueIdentifier to true to auto-merge contacts sharing the same value.",
      inputSchema: {
        type: "object",
        properties: {
          label: { type: "string", description: "Human-readable field name" },
          alias: { type: "string", description: "Machine name / field alias (auto-generated if not set)" },
          type: { type: "string", enum: ["text", "textarea", "number", "email", "tel", "url", "date", "datetime", "boolean", "select", "multiselect", "lookup", "country", "region", "timezone", "locale"], description: "Field data type" },
          group: { type: "string", enum: ["core", "social", "personal", "professional"], description: "Field group in the contact detail view" },
          defaultValue: { type: "string" },
          isRequired: { type: "boolean" },
          isPubliclyUpdatable: { type: "boolean", description: "Whether the field can be updated via forms/tracking" },
          isUniqueIdentifier: { type: "boolean", description: "If true, contacts with the same value will be auto-merged" },
          isPublished: { type: "boolean" },
          order: { type: "number", description: "Display order within its group" },
          properties: { type: "object", description: "For select/multiselect: {list: [{label: 'Option A', value: 'a'}, ...]}" },
        },
        required: ["label", "type"],
      },
    },
    {
      name: "mautic_update_contact_field",
      description: "Update a custom contact field's metadata (label, default, isRequired, etc.)",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          label: { type: "string" },
          alias: { type: "string" },
          defaultValue: { type: "string" },
          isRequired: { type: "boolean" },
          isPubliclyUpdatable: { type: "boolean" },
          isUniqueIdentifier: { type: "boolean" },
          isPublished: { type: "boolean" },
          order: { type: "number" },
          properties: { type: "object" },
        },
        required: ["id"],
      },
    },
    {
      name: "mautic_delete_contact_field",
      description: "Delete a custom contact field. WARNING: This permanently removes the field and all stored data for it across all contacts.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },

    // ── COMPANY FIELDS ────────────────────────────────────────
    {
      name: "mautic_list_company_fields",
      description: "List all company custom fields with their configuration",
      inputSchema: {
        type: "object",
        properties: {
          search: { type: "string" },
          limit: { type: "number", default: 30 },
          start: { type: "number", default: 0 },
        },
      },
    },
    {
      name: "mautic_create_company_field",
      description: "Create a new custom company field",
      inputSchema: {
        type: "object",
        properties: {
          label: { type: "string" },
          alias: { type: "string" },
          type: { type: "string", enum: ["text", "textarea", "number", "email", "tel", "url", "date", "datetime", "boolean", "select", "multiselect", "lookup", "country", "region", "timezone", "locale"] },
          group: { type: "string" },
          defaultValue: { type: "string" },
          isRequired: { type: "boolean" },
          isPublished: { type: "boolean" },
          order: { type: "number" },
          properties: { type: "object" },
        },
        required: ["label", "type"],
      },
    },
    {
      name: "mautic_update_company_field",
      description: "Update a custom company field's metadata",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          label: { type: "string" },
          alias: { type: "string" },
          defaultValue: { type: "string" },
          isRequired: { type: "boolean" },
          isPublished: { type: "boolean" },
          order: { type: "number" },
          properties: { type: "object" },
        },
        required: ["id"],
      },
    },
    {
      name: "mautic_delete_company_field",
      description: "Delete a custom company field. WARNING: Permanently removes the field and data.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },

    // ── SEGMENTS ──────────────────────────────────────────────
    {
      name: "mautic_list_segments",
      description: "List Mautic segments. Use withCounts=true (v7+) to include contact counts per segment.",
      inputSchema: {
        type: "object",
        properties: {
          search: { type: "string" },
          limit: { type: "number", default: 10 },
          start: { type: "number", default: 0 },
          withCounts: { type: "boolean", description: "Include contact counts per segment (Mautic v7+ only)" },
        },
      },
    },
    {
      name: "mautic_get_segment",
      description: "Get a Mautic segment by ID",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_create_segment",
      description: "Create a Mautic segment. Use filters to define targeting rules programmatically. Each filter needs: glue (and/or), field (contact field alias like email, last_active), object (lead or company), type (text/number/date/boolean), operator (=, !=, like, !like, regexp, empty, startsWith, gt, gte, lt, lte), and properties ({filter: 'the value'}). Relative dates supported: today, -1 day, +2 weeks, 3 months ago.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          alias: { type: "string" },
          description: { type: "string" },
          isPublished: { type: "boolean" },
          isGlobal: { type: "boolean" },
          isPreferenceCenter: { type: "boolean" },
          publicName: { type: "string" },
          filters: {
            type: "array",
            description: "Array of filter rule objects defining the segment criteria",
            items: {
              type: "object",
              properties: {
                glue: { type: "string", enum: ["and", "or"], description: "Logical connector between filters" },
                field: { type: "string", description: "Contact/company field alias (e.g. email, city, last_active, country)" },
                object: { type: "string", enum: ["lead", "company"], description: "Entity being filtered" },
                type: { type: "string", enum: ["text", "number", "date", "datetime", "boolean", "select", "multiselect", "lookup", "email", "tel", "url", "region", "country", "timezone", "locale"], description: "Field data type" },
                operator: { type: "string", enum: ["=", "!=", "like", "!like", "regexp", "!regexp", "empty", "!empty", "startsWith", "endsWith", "contains", "gt", "gte", "lt", "lte", "in", "!in", "between", "!between"], description: "Comparison operator" },
                properties: { type: "object", description: "Must contain 'filter' key with the value to match. E.g. {filter: 'gmail.com'} or {filter: '-30 days'}" },
              },
              required: ["glue", "field", "type", "operator"],
            },
          },
        },
        required: ["name"],
      },
    },
    {
      name: "mautic_update_segment",
      description: "Update a Mautic segment. Include filters array to replace all segment filter criteria. Same filter schema as create_segment.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          name: { type: "string" },
          alias: { type: "string" },
          description: { type: "string" },
          isPublished: { type: "boolean" },
          isGlobal: { type: "boolean" },
          isPreferenceCenter: { type: "boolean" },
          publicName: { type: "string" },
          filters: {
            type: "array",
            description: "Array of filter rule objects. Replaces ALL existing filters.",
            items: {
              type: "object",
              properties: {
                glue: { type: "string", enum: ["and", "or"] },
                field: { type: "string" },
                object: { type: "string", enum: ["lead", "company"] },
                type: { type: "string" },
                operator: { type: "string" },
                properties: { type: "object" },
              },
              required: ["glue", "field", "type", "operator"],
            },
          },
        },
        required: ["id"],
      },
    },
    {
      name: "mautic_delete_segment",
      description: "Delete a Mautic segment",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_add_contact_to_segment",
      description: "Add contact to segment",
      inputSchema: {
        type: "object",
        properties: {
          segmentId: { type: "number" },
          contactId: { type: "number" },
        },
        required: ["segmentId", "contactId"],
      },
    },
    {
      name: "mautic_remove_contact_from_segment",
      description: "Remove contact from segment",
      inputSchema: {
        type: "object",
        properties: {
          segmentId: { type: "number" },
          contactId: { type: "number" },
        },
        required: ["segmentId", "contactId"],
      },
    },
    {
      name: "mautic_batch_add_contacts_to_segment",
      description: "Add multiple contacts to a segment in a single request. More efficient than individual add calls when working with large contact lists.",
      inputSchema: {
        type: "object",
        properties: {
          segmentId: { type: "number" },
          contactIds: { type: "array", items: { type: "number" }, description: "Array of contact IDs to add to the segment" },
        },
        required: ["segmentId", "contactIds"],
      },
    },

    // ── CAMPAIGNS ─────────────────────────────────────────────
    {
      name: "mautic_list_campaigns",
      description: "List campaigns",
      inputSchema: {
        type: "object",
        properties: {
          search: { type: "string" },
          limit: { type: "number", default: 10 },
          start: { type: "number", default: 0 },
        },
      },
    },
    {
      name: "mautic_get_campaign",
      description: "Get campaign by ID",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_create_campaign",
      description: "Create campaign. To build campaign flows programmatically, include 'events' array and 'canvasSettings'. Each event needs: name, type (campaign.event), eventType (action/decision/condition), anchor (leadsource/top/bottom), anchorEventType (source/action/decision), tempId (string like 'new_1'), and type-specific properties. Use parent property to chain events (reference tempIds). For decisions, children must set decisionPath to 'yes' or 'no'. canvasSettings defines node positions: {nodes: [{id: 'new_1', positionX: 200, positionY: 100}, ...]}.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          alias: { type: "string" },
          description: { type: "string" },
          isPublished: { type: "boolean" },
          category: { type: "number" },
          events: { type: "array", items: { type: "object" }, description: "Campaign builder events (actions, decisions, conditions)" },
          canvasSettings: { type: "object", description: "Visual layout: {nodes: [{id: 'new_1', positionX: 200, positionY: 100}]}" },
          lists: { type: "array", items: { type: "object" }, description: "Segment sources: [{id: segmentId}]" },
          forms: { type: "array", items: { type: "object" }, description: "Form sources: [{id: formId}]" },
        },
        required: ["name"],
      },
    },
    {
      name: "mautic_update_campaign",
      description: "Update campaign. Can modify events, canvasSettings, and segment/form sources. WARNING: passing events replaces ALL existing events.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          name: { type: "string" },
          alias: { type: "string" },
          description: { type: "string" },
          isPublished: { type: "boolean" },
          category: { type: "number" },
          events: { type: "array", items: { type: "object" } },
          canvasSettings: { type: "object" },
          lists: { type: "array", items: { type: "object" } },
          forms: { type: "array", items: { type: "object" } },
        },
        required: ["id"],
      },
    },
    {
      name: "mautic_delete_campaign",
      description: "Delete campaign",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_add_contact_to_campaign",
      description: "Add contact to campaign",
      inputSchema: {
        type: "object",
        properties: {
          campaignId: { type: "number" },
          contactId: { type: "number" },
        },
        required: ["campaignId", "contactId"],
      },
    },
    {
      name: "mautic_remove_contact_from_campaign",
      description: "Remove contact from campaign",
      inputSchema: {
        type: "object",
        properties: {
          campaignId: { type: "number" },
          contactId: { type: "number" },
        },
        required: ["campaignId", "contactId"],
      },
    },

    {
      name: "mautic_get_campaign_events",
      description: "Get all events (actions, decisions, conditions) for a campaign's builder canvas",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_get_campaign_event",
      description: "Get details for a specific campaign event by its event ID",
      inputSchema: {
        type: "object",
        properties: { eventId: { type: "number" } },
        required: ["eventId"],
      },
    },
    {
      name: "mautic_clone_campaign",
      description: "Clone an entire campaign including all builder events, actions, decisions, and conditions",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_export_campaign",
      description: "Export a campaign as JSON including all events, actions, decisions, and connections. Useful for backup, migration between environments, or templating.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_import_campaign",
      description: "Import a campaign from a previously exported JSON structure. Creates a new campaign with all events and connections.",
      inputSchema: {
        type: "object",
        properties: {
          campaign: { type: "object", description: "The full campaign JSON (as returned by mautic_export_campaign)" },
        },
        required: ["campaign"],
      },
    },
    // NOTE: clone_email and clone_form removed — Mautic v7 has no API clone
    // endpoints for emails or forms. Only campaign clone exists (/api/campaigns/clone/{id}).

    {
      name: "mautic_preview_email",
      description: "Get the HTML content of an email without sending it. Returns the customHtml template, subject, and name. Useful for inspecting email content and validating tokens before delivery.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          contactId: { type: "number", description: "Optional: render the email as it would appear for this specific contact (resolves personalization tokens)" },
        },
        required: ["id"],
      },
    },

    // ── EMAILS ────────────────────────────────────────────────
    {
      name: "mautic_list_emails",
      description: "List emails",
      inputSchema: {
        type: "object",
        properties: {
          search: { type: "string" },
          limit: { type: "number", default: 10 },
          start: { type: "number", default: 0 },
        },
      },
    },
    {
      name: "mautic_get_email",
      description: "Get email by ID",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_create_email",
      description: "Create email. For A/B testing: set variantParentId to the original email ID, and variantSettings with {winnerCriteria: 'email.openrate' or 'email.clickrate', sendDelay: 'P1D' (ISO 8601 duration to wait before picking winner), readCount: minimum opens to declare winner}.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          subject: { type: "string" },
          customHtml: { type: "string" },
          emailType: { type: "string", enum: ["template", "list"], default: "template" },
          isPublished: { type: "boolean" },
          template: { type: "string" },
          language: { type: "string" },
          category: { type: "number" },
          fromName: { type: "string", description: "Sender display name" },
          fromAddress: { type: "string", description: "Sender email address" },
          replyToAddress: { type: "string", description: "Reply-to email address" },
          bccAddress: { type: "string", description: "BCC email address" },
          lists: { type: "array", items: { type: "number" }, description: "Segment IDs to attach for list-type emails" },
          variantParentId: { type: "number", description: "ID of the parent email to create an A/B variant for" },
          variantSettings: { type: "object", description: "A/B test config: {winnerCriteria: 'email.openrate'|'email.clickrate', sendDelay: 'P1D', readCount: 100}" },
        },
        required: ["name", "subject", "customHtml"],
      },
    },
    {
      name: "mautic_update_email",
      description: "Update email. Can also modify A/B test settings via variantSettings.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          name: { type: "string" },
          subject: { type: "string" },
          customHtml: { type: "string" },
          emailType: { type: "string", enum: ["template", "list"] },
          isPublished: { type: "boolean" },
          template: { type: "string" },
          language: { type: "string" },
          category: { type: "number" },
          fromName: { type: "string", description: "Sender display name" },
          fromAddress: { type: "string", description: "Sender email address" },
          replyToAddress: { type: "string", description: "Reply-to email address" },
          bccAddress: { type: "string", description: "BCC email address" },
          lists: { type: "array", items: { type: "number" }, description: "Segment IDs for list-type emails" },
          variantParentId: { type: "number" },
          variantSettings: { type: "object" },
        },
        required: ["id"],
      },
    },
    {
      name: "mautic_delete_email",
      description: "Delete email",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_send_email_to_contact",
      description: "Send email to contact. Supports custom tokens (dynamic placeholders like {custom_link}) and asset attachments. Tokens replace {token_name} in email body at send time.",
      inputSchema: {
        type: "object",
        properties: {
          emailId: { type: "number" },
          contactId: { type: "number" },
          tokens: { type: "object", description: "Custom token key-value pairs, e.g. {'{custom_link}': 'https://example.com'}" },
          assetAttachments: { type: "array", items: { type: "number" }, description: "Array of Mautic asset IDs to attach to the email" },
        },
        required: ["emailId", "contactId"],
      },
    },
    {
      name: "mautic_send_email_to_segment",
      description: "Send email to segment",
      inputSchema: {
        type: "object",
        properties: {
          emailId: { type: "number" },
          segmentId: { type: "number" },
        },
        required: ["emailId", "segmentId"],
      },
    },

    // ── REPORTS ────────────────────────────────────────────────
    {
      name: "mautic_get_reports",
      description: "List reports",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "number", default: 10 },
          start: { type: "number", default: 0 },
        },
      },
    },
    {
      name: "mautic_get_report",
      description: "Get report metadata by ID",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_get_report_data",
      description: "Execute a report and get its tabular data rows. Use dateFrom/dateTo to set the date range. Response contains 'data' (rows array) and 'dataColumns' (field alias to label mapping).",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          dateFrom: { type: "string", description: "Start date in ISO format or relative (e.g. '-30 days', '2024-01-01')" },
          dateTo: { type: "string", description: "End date in ISO format or relative (e.g. 'today', '2024-12-31')" },
          limit: { type: "number", default: 30, description: "Records per page" },
          page: { type: "number", default: 1, description: "Page number for pagination" },
        },
        required: ["id"],
      },
    },

    // ── WEBHOOKS ──────────────────────────────────────────────
    {
      name: "mautic_list_webhooks",
      description: "List webhooks",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "number", default: 10 },
          start: { type: "number", default: 0 },
        },
      },
    },
    {
      name: "mautic_get_webhook",
      description: "Get webhook by ID",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_create_webhook",
      description: "Create webhook. Set isQueuedOnly=true (recommended for production) to queue events and dispatch asynchronously instead of blocking the UI.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          webhookUrl: { type: "string" },
          description: { type: "string" },
          isPublished: { type: "boolean" },
          events: { type: "array", items: { type: "string" } },
          eventsOrderbyDir: { type: "string", description: "Event delivery order direction" },
          isQueuedOnly: { type: "boolean", description: "Queue events to DB and dispatch asynchronously. Recommended for production to prevent UI blocking." },
        },
        required: ["name", "webhookUrl"],
      },
    },
    {
      name: "mautic_update_webhook",
      description: "Update an existing webhook's name, URL, events, or publish status. Set isQueuedOnly=true to enable async event dispatch.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          name: { type: "string" },
          webhookUrl: { type: "string" },
          description: { type: "string" },
          isPublished: { type: "boolean" },
          events: { type: "array", items: { type: "string" }, description: "Mautic webhook event triggers to subscribe to" },
          eventsOrderbyDir: { type: "string", description: "Event delivery order direction" },
          isQueuedOnly: { type: "boolean", description: "Queue events to DB and dispatch asynchronously" },
        },
        required: ["id"],
      },
    },
    {
      name: "mautic_delete_webhook",
      description: "Delete webhook",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },

    // ── CATEGORIES ────────────────────────────────────────────
    {
      name: "mautic_list_categories",
      description: "List categories",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "mautic_get_category",
      description: "Get category by ID",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_create_category",
      description: "Create category",
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string" },
          alias: { type: "string" },
          description: { type: "string" },
          color: { type: "string" },
          bundle: { type: "string" },
          isPublished: { type: "boolean" },
        },
        required: ["title"],
      },
    },
    {
      name: "mautic_update_category",
      description: "Update category",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          title: { type: "string" },
          alias: { type: "string" },
          description: { type: "string" },
          color: { type: "string" },
          bundle: { type: "string" },
          isPublished: { type: "boolean" },
        },
        required: ["id"],
      },
    },
    {
      name: "mautic_delete_category",
      description: "Delete category",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },

    // ── COMPANIES ─────────────────────────────────────────────
    {
      name: "mautic_list_companies",
      description: "List companies",
      inputSchema: {
        type: "object",
        properties: {
          search: { type: "string" },
          limit: { type: "number", default: 10 },
          start: { type: "number", default: 0 },
        },
      },
    },
    {
      name: "mautic_get_company",
      description: "Get company by ID",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_create_company",
      description: "Create company with standard or custom field aliases",
      inputSchema: {
        type: "object",
        properties: { fields: { type: "object" } },
        required: ["fields"],
      },
    },
    {
      name: "mautic_update_company",
      description: "Update company with standard or custom field aliases",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          fields: { type: "object" },
        },
        required: ["id", "fields"],
      },
    },
    {
      name: "mautic_delete_company",
      description: "Delete company",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_add_contact_to_company",
      description: "Add contact to company",
      inputSchema: {
        type: "object",
        properties: {
          companyId: { type: "number" },
          contactId: { type: "number" },
        },
        required: ["companyId", "contactId"],
      },
    },
    {
      name: "mautic_remove_contact_from_company",
      description: "Remove contact from company",
      inputSchema: {
        type: "object",
        properties: {
          companyId: { type: "number" },
          contactId: { type: "number" },
        },
        required: ["companyId", "contactId"],
      },
    },

    // ── NOTES ─────────────────────────────────────────────────
    {
      name: "mautic_list_notes",
      description: "List Mautic notes",
      inputSchema: {
        type: "object",
        properties: {
          search: { type: "string" },
          limit: { type: "number", default: 10 },
          start: { type: "number", default: 0 },
        },
      },
    },
    {
      name: "mautic_get_note",
      description: "Get a Mautic note by ID",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_create_note",
      description: "Create a Mautic note",
      inputSchema: {
        type: "object",
        properties: {
          text: { type: "string" },
          contact: { type: "number" },
          type: { type: "string" },
          isPrivate: { type: "boolean" },
        },
        required: ["text", "contact"],
      },
    },
    {
      name: "mautic_delete_note",
      description: "Delete a Mautic note",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_update_note",
      description: "Update a Mautic note",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          text: { type: "string" },
          contact: { type: "number" },
          type: { type: "string" },
          isPrivate: { type: "boolean" },
        },
        required: ["id"],
      },
    },

    // ── TAGS ──────────────────────────────────────────────────
    {
      name: "mautic_list_tags",
      description: "List Mautic tags",
      inputSchema: {
        type: "object",
        properties: {
          search: { type: "string" },
          limit: { type: "number", default: 10 },
          start: { type: "number", default: 0 },
        },
      },
    },
    {
      name: "mautic_get_tag",
      description: "Get a Mautic tag by ID",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_create_tag",
      description: "Create a Mautic tag",
      inputSchema: {
        type: "object",
        properties: { tag: { type: "string" } },
        required: ["tag"],
      },
    },
    {
      name: "mautic_delete_tag",
      description: "Delete a Mautic tag",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },

    // ── FORMS ─────────────────────────────────────────────────
    {
      name: "mautic_list_forms",
      description: "List Mautic forms",
      inputSchema: {
        type: "object",
        properties: {
          search: { type: "string" },
          limit: { type: "number", default: 10 },
          start: { type: "number", default: 0 },
        },
      },
    },
    {
      name: "mautic_get_form",
      description: "Get a Mautic form by ID",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_create_form",
      description: "Create a Mautic form",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          alias: { type: "string" },
          description: { type: "string" },
          isPublished: { type: "boolean" },
          formType: { type: "string" },
          postAction: { type: "string" },
          template: { type: "string" },
        },
        required: ["name"],
      },
    },
    {
      name: "mautic_update_form",
      description: "Update a Mautic form",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          name: { type: "string" },
          alias: { type: "string" },
          description: { type: "string" },
          isPublished: { type: "boolean" },
          formType: { type: "string" },
          postAction: { type: "string" },
          template: { type: "string" },
        },
        required: ["id"],
      },
    },
    {
      name: "mautic_delete_form",
      description: "Delete a Mautic form",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },

    // ── PAGES ─────────────────────────────────────────────────
    {
      name: "mautic_list_pages",
      description: "List Mautic pages",
      inputSchema: {
        type: "object",
        properties: {
          search: { type: "string" },
          limit: { type: "number", default: 10 },
          start: { type: "number", default: 0 },
        },
      },
    },
    {
      name: "mautic_get_page",
      description: "Get a Mautic page by ID",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_create_page",
      description: "Create a Mautic page",
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string" },
          alias: { type: "string" },
          content: { type: "string" },
          isPublished: { type: "boolean" },
          language: { type: "string" },
          template: { type: "string" },
          category: { type: "number" },
        },
        required: ["title"],
      },
    },
    {
      name: "mautic_update_page",
      description: "Update a Mautic page",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          title: { type: "string" },
          alias: { type: "string" },
          content: { type: "string" },
          isPublished: { type: "boolean" },
          language: { type: "string" },
          template: { type: "string" },
          category: { type: "number" },
        },
        required: ["id"],
      },
    },
    {
      name: "mautic_delete_page",
      description: "Delete a Mautic page",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },

    // ── USERS ─────────────────────────────────────────────────
    {
      name: "mautic_list_users",
      description: "List Mautic users",
      inputSchema: {
        type: "object",
        properties: {
          search: { type: "string" },
          limit: { type: "number", default: 10 },
          start: { type: "number", default: 0 },
        },
      },
    },
    {
      name: "mautic_get_user",
      description: "Get a Mautic user by ID",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },

    // ── STATS ─────────────────────────────────────────────────
    {
      name: "mautic_list_stats",
      description: "List all 34+ queryable stat tables available in Mautic. Returns table names you can use with mautic_get_stat (e.g. email_stats, page_hits, campaign_lead_event_log, form_submissions, lead_lists_leads, leads, emails, etc).",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "mautic_get_stat",
      description: "Query a Mautic stat table with SQL-like filtering. Table is the stat table name from mautic_list_stats. Supports where filters with operators: eq, neq, gt, lt, gte, lte, like, in, between. Supports order for sorting.",
      inputSchema: {
        type: "object",
        properties: {
          table: { type: "string", description: "Stat table name (e.g. 'email_stats', 'page_hits', 'campaign_lead_event_log', 'form_submissions', 'lead_lists_leads')" },
          limit: { type: "number", default: 100 },
          start: { type: "number", default: 0 },
          where: {
            type: "array",
            items: { type: "object" },
            description: "Array of filter conditions: [{col:'email_id', expr:'eq', val:'5'}, {col:'is_read', expr:'eq', val:'1'}]",
          },
          order: {
            type: "array",
            items: { type: "object" },
            description: "Array of sort orders: [{col:'date_sent', dir:'DESC'}]",
          },
        },
        required: ["table"],
      },
    },

    // ── STAGES ────────────────────────────────────────────────
    {
      name: "mautic_list_stages",
      description: "List stages",
      inputSchema: {
        type: "object",
        properties: {
          search: { type: "string" },
          limit: { type: "number", default: 10 },
          start: { type: "number", default: 0 },
        },
      },
    },
    {
      name: "mautic_get_stage",
      description: "Get stage by ID",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_create_stage",
      description: "Create stage",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          description: { type: "string" },
          weight: { type: "number" },
          isPublished: { type: "boolean" },
        },
        required: ["name"],
      },
    },
    {
      name: "mautic_update_stage",
      description: "Update stage",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          name: { type: "string" },
          description: { type: "string" },
          weight: { type: "number" },
          isPublished: { type: "boolean" },
        },
        required: ["id"],
      },
    },
    {
      name: "mautic_delete_stage",
      description: "Delete stage",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_add_contact_to_stage",
      description: "Add contact to stage",
      inputSchema: {
        type: "object",
        properties: {
          stageId: { type: "number" },
          contactId: { type: "number" },
        },
        required: ["stageId", "contactId"],
      },
    },
    {
      name: "mautic_remove_contact_from_stage",
      description: "Remove contact from stage",
      inputSchema: {
        type: "object",
        properties: {
          stageId: { type: "number" },
          contactId: { type: "number" },
        },
        required: ["stageId", "contactId"],
      },
    },

    // ── POINTS ────────────────────────────────────────────────
    {
      name: "mautic_add_contact_points",
      description: "Add points to a contact",
      inputSchema: {
        type: "object",
        properties: {
          contactId: { type: "number" },
          points: { type: "number" },
        },
        required: ["contactId", "points"],
      },
    },
    {
      name: "mautic_subtract_contact_points",
      description: "Subtract points from a contact",
      inputSchema: {
        type: "object",
        properties: {
          contactId: { type: "number" },
          points: { type: "number" },
        },
        required: ["contactId", "points"],
      },
    },
    {
      name: "mautic_list_point_triggers",
      description: "List point triggers",
      inputSchema: {
        type: "object",
        properties: {
          search: { type: "string" },
          limit: { type: "number", default: 10 },
          start: { type: "number", default: 0 },
        },
      },
    },
    {
      name: "mautic_get_point_trigger",
      description: "Get point trigger by ID",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_list_point_actions",
      description: "List point actions",
      inputSchema: {
        type: "object",
        properties: {
          search: { type: "string" },
          limit: { type: "number", default: 10 },
          start: { type: "number", default: 0 },
        },
      },
    },
    {
      name: "mautic_get_point_action",
      description: "Get point action by ID",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },

    // ── POINT GROUPS (v5+) ────────────────────────────────────
    {
      name: "mautic_list_point_groups",
      description: "List point groups / scoring buckets (Mautic 5+ only). Enables multi-dimensional lead scoring.",
      inputSchema: {
        type: "object",
        properties: {
          search: { type: "string" },
          limit: { type: "number", default: 10 },
          start: { type: "number", default: 0 },
        },
      },
    },
    {
      name: "mautic_get_point_group",
      description: "Get point group by ID (Mautic 5+)",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_create_point_group",
      description: "Create a new point scoring group/bucket (Mautic 5+)",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          description: { type: "string" },
          isPublished: { type: "boolean" },
        },
        required: ["name"],
      },
    },
    {
      name: "mautic_update_point_group",
      description: "Update a point group (Mautic 5+)",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          name: { type: "string" },
          description: { type: "string" },
          isPublished: { type: "boolean" },
        },
        required: ["id"],
      },
    },
    {
      name: "mautic_delete_point_group",
      description: "Delete a point group (Mautic 5+)",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },

    // ── ASSETS ────────────────────────────────────────────────
    {
      name: "mautic_list_assets",
      description: "List assets (files used in emails/pages)",
      inputSchema: {
        type: "object",
        properties: {
          search: { type: "string" },
          limit: { type: "number", default: 10 },
          start: { type: "number", default: 0 },
        },
      },
    },
    {
      name: "mautic_get_asset",
      description: "Get asset by ID",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_create_asset",
      description: "Create a new asset. For remote files, set storageLocation to 'remote' and file to the full URL. For local files, set storageLocation to 'local' and file to the filename already in Mautic's media folder.",
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string", description: "Internal name of the asset" },
          storageLocation: { type: "string", enum: ["local", "remote"], description: "Where the file lives" },
          file: { type: "string", description: "Filename (local) or full URL (remote)" },
          alias: { type: "string" },
          description: { type: "string" },
          language: { type: "string" },
          isPublished: { type: "boolean" },
          publishUp: { type: "string", description: "ISO datetime when asset becomes available" },
          publishDown: { type: "string", description: "ISO datetime when asset becomes unavailable" },
          category: { type: "number" },
        },
        required: ["title", "storageLocation", "file"],
      },
    },
    {
      name: "mautic_update_asset",
      description: "Update asset metadata (title, description, language, category, publish state)",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          title: { type: "string" },
          alias: { type: "string" },
          description: { type: "string" },
          language: { type: "string" },
          isPublished: { type: "boolean" },
          publishUp: { type: "string" },
          publishDown: { type: "string" },
          category: { type: "number" },
        },
        required: ["id"],
      },
    },
    {
      name: "mautic_delete_asset",
      description: "Delete an asset and its file reference",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },

    // ── DYNAMIC CONTENT ───────────────────────────────────────
    {
      name: "mautic_list_dynamic_contents",
      description: "List dynamic content items",
      inputSchema: {
        type: "object",
        properties: {
          search: { type: "string" },
          limit: { type: "number", default: 10 },
          start: { type: "number", default: 0 },
        },
      },
    },
    {
      name: "mautic_get_dynamic_content",
      description: "Get dynamic content by ID",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_create_dynamic_content",
      description: "Create dynamic content",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          content: { type: "string" },
          isPublished: { type: "boolean" },
          language: { type: "string" },
          isCampaignBased: { type: "boolean" },
          slotName: { type: "string" },
          category: { type: "number" },
        },
        required: ["name"],
      },
    },
    {
      name: "mautic_update_dynamic_content",
      description: "Update dynamic content",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          name: { type: "string" },
          content: { type: "string" },
          isPublished: { type: "boolean" },
          language: { type: "string" },
          isCampaignBased: { type: "boolean" },
          slotName: { type: "string" },
          category: { type: "number" },
        },
        required: ["id"],
      },
    },
    {
      name: "mautic_delete_dynamic_content",
      description: "Delete dynamic content",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },

    // ── FOCUS ITEMS ───────────────────────────────────────────
    {
      name: "mautic_list_focus",
      description: "List focus items (popups, bars, modals, notifications)",
      inputSchema: {
        type: "object",
        properties: {
          search: { type: "string" },
          limit: { type: "number", default: 10 },
          start: { type: "number", default: 0 },
        },
      },
    },
    {
      name: "mautic_get_focus",
      description: "Get focus item by ID",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_create_focus",
      description: "Create focus item (popup, bar, modal, notification)",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          description: { type: "string" },
          isPublished: { type: "boolean" },
          type: { type: "string", enum: ["notice", "modal", "bar", "page"] },
          style: { type: "string", enum: ["bar", "modal", "notification", "page"] },
          properties: { type: "object" },
          category: { type: "number" },
        },
        required: ["name"],
      },
    },
    {
      name: "mautic_update_focus",
      description: "Update focus item",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          name: { type: "string" },
          description: { type: "string" },
          isPublished: { type: "boolean" },
          type: { type: "string" },
          style: { type: "string" },
          properties: { type: "object" },
          category: { type: "number" },
        },
        required: ["id"],
      },
    },
    {
      name: "mautic_delete_focus",
      description: "Delete focus item",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },

    // ── FORM SUBMISSIONS ──────────────────────────────────────
    {
      name: "mautic_get_form_submissions",
      description: "Get submissions for a form",
      inputSchema: {
        type: "object",
        properties: {
          formId: { type: "number" },
          limit: { type: "number", default: 10 },
          start: { type: "number", default: 0 },
        },
        required: ["formId"],
      },
    },
    {
      name: "mautic_get_form_submission",
      description: "Get a specific form submission by ID",
      inputSchema: {
        type: "object",
        properties: {
          formId: { type: "number" },
          submissionId: { type: "number" },
        },
        required: ["formId", "submissionId"],
      },
    },

    // ── ROLES ─────────────────────────────────────────────────
    {
      name: "mautic_list_roles",
      description: "List user roles",
      inputSchema: {
        type: "object",
        properties: {
          search: { type: "string" },
          limit: { type: "number", default: 10 },
          start: { type: "number", default: 0 },
        },
      },
    },
    {
      name: "mautic_get_role",
      description: "Get user role by ID",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },

    // ── DEVICES ───────────────────────────────────────────────
    {
      name: "mautic_get_contact_devices",
      description: "Get devices tracked for a contact",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          search: { type: "string" },
          limit: { type: "number", default: 10 },
          start: { type: "number", default: 0 },
        },
        required: ["id"],
      },
    },

    // ── THEMES ────────────────────────────────────────────────
    {
      name: "mautic_list_themes",
      description: "List available themes",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "mautic_get_theme",
      description: "Get theme by name",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      },
    },

    // ── CONTACT BATCH ─────────────────────────────────────────
    {
      name: "mautic_batch_contacts",
      description: "Create or update multiple contacts in a single request (batch). Each item needs at minimum an email or other identifying field.",
      inputSchema: {
        type: "object",
        properties: {
          contacts: {
            type: "array",
            items: { type: "object" },
            description: "Array of contact field objects to create/update",
          },
        },
        required: ["contacts"],
      },
    },
    {
      name: "mautic_batch_delete_contacts",
      description: "Delete multiple contacts in a single request",
      inputSchema: {
        type: "object",
        properties: {
          ids: {
            type: "array",
            items: { type: "number" },
            description: "Array of contact IDs to delete",
          },
        },
        required: ["ids"],
      },
    },

    // NOTE: CSV import API does not exist in Mautic v5/v7 (UI/CLI only).
    // Use mautic_batch_contacts for programmatic bulk import instead.

    // ── NEW v1.2.0 TOOLS ─────────────────────────────────────

    // Email statistics (via stats table)
    {
      name: "mautic_get_email_stats",
      description: "Get detailed email statistics (sends, opens, bounces, failures) for a specific email or across all emails. Queries the email_stats table. Use where filters to narrow by email_id, date range, is_read, is_failed, etc.",
      inputSchema: {
        type: "object",
        properties: {
          emailId: { type: "number", description: "Filter stats to a specific email ID" },
          dateFrom: { type: "string", description: "Filter by date_sent >= this value (YYYY-MM-DD)" },
          dateTo: { type: "string", description: "Filter by date_sent <= this value (YYYY-MM-DD)" },
          isRead: { type: "boolean", description: "Filter to only read (true) or unread (false) emails" },
          isFailed: { type: "boolean", description: "Filter to only failed (true) or successful (false) sends" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "date_sent" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },

    // Campaign contacts
    {
      name: "mautic_get_campaign_contacts",
      description: "List all contacts in a campaign with their membership status. Returns contact IDs, date added, and whether they were manually removed.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number", description: "Campaign ID" },
          limit: { type: "number", default: 25 },
          start: { type: "number", default: 0 },
        },
        required: ["id"],
      },
    },

    // Campaign event log (via stats table)
    {
      name: "mautic_get_campaign_event_log",
      description: "Get the execution log for campaign events — shows which contacts triggered which campaign nodes and when. Queries the campaign_lead_event_log stats table. Filter by campaign_id, lead_id, event_id, or date range.",
      inputSchema: {
        type: "object",
        properties: {
          campaignId: { type: "number", description: "Filter by campaign ID" },
          contactId: { type: "number", description: "Filter by contact/lead ID" },
          eventId: { type: "number", description: "Filter by specific event ID" },
          dateFrom: { type: "string", description: "Filter by date_triggered >= (YYYY-MM-DD)" },
          dateTo: { type: "string", description: "Filter by date_triggered <= (YYYY-MM-DD)" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
        },
      },
    },

    // Audit log (via stats table)
    {
      name: "mautic_get_audit_log",
      description: "Get the system audit log showing who did what and when. Queries the audit_log stats table. Filter by bundle (e.g. 'lead', 'email', 'campaign'), object, action, user_id, or date range.",
      inputSchema: {
        type: "object",
        properties: {
          bundle: { type: "string", description: "Filter by bundle (e.g. 'lead', 'email', 'campaign', 'form')" },
          object: { type: "string", description: "Filter by object type" },
          action: { type: "string", description: "Filter by action (e.g. 'create', 'update', 'delete')" },
          userId: { type: "number", description: "Filter by user ID who performed the action" },
          dateFrom: { type: "string", description: "Filter by date_added >= (YYYY-MM-DD)" },
          dateTo: { type: "string", description: "Filter by date_added <= (YYYY-MM-DD)" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
        },
      },
    },

    // Webhook triggers discovery
    {
      name: "mautic_get_webhook_triggers",
      description: "Get the list of all available webhook event trigger types. Returns the exact trigger key strings to use when creating webhooks (e.g. 'mautic.lead_post_save_new', 'mautic.email_on_send').",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },

    // Files API
    {
      name: "mautic_list_files",
      description: "List files in a Mautic directory. Use dir='images' for images or dir='media' for media files.",
      inputSchema: {
        type: "object",
        properties: {
          dir: { type: "string", enum: ["images", "media"], description: "Directory to list: 'images' or 'media'" },
        },
        required: ["dir"],
      },
    },
    {
      name: "mautic_create_file",
      description: "Upload a file to Mautic. Send as base64-encoded content. Use dir='images' for images or dir='media' for media files.",
      inputSchema: {
        type: "object",
        properties: {
          dir: { type: "string", enum: ["images", "media"], description: "Target directory" },
          file: { type: "string", description: "Base64-encoded file content" },
          name: { type: "string", description: "Filename including extension" },
        },
        required: ["dir", "file", "name"],
      },
    },
    {
      name: "mautic_delete_file",
      description: "Delete a file from Mautic's images or media directory.",
      inputSchema: {
        type: "object",
        properties: {
          dir: { type: "string", enum: ["images", "media"], description: "Directory" },
          file: { type: "string", description: "Filename to delete" },
        },
        required: ["dir", "file"],
      },
    },

    // Dashboard data
    {
      name: "mautic_get_dashboard_data",
      description: "Get dashboard widget data from Mautic. Optionally filter by widget type. Returns data for reporting/analytics dashboards.",
      inputSchema: {
        type: "object",
        properties: {
          type: { type: "string", description: "Optional widget type to filter by" },
        },
      },
    },

    // Users self
    {
      name: "mautic_get_self",
      description: "Get the currently authenticated API user's profile and permissions.",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },

    // User permission check
    {
      name: "mautic_check_user_permissions",
      description: "Check specific permissions for a user. Useful for diagnosing 403 errors.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number", description: "User ID to check" },
          permissions: {
            type: "array",
            items: { type: "string" },
            description: "Permission strings to check (e.g. ['lead:leads:editother', 'lead:lists:editother'])",
          },
        },
        required: ["id", "permissions"],
      },
    },

    // Form field and action delete
    {
      name: "mautic_delete_form_field",
      description: "Delete a specific field from a form.",
      inputSchema: {
        type: "object",
        properties: {
          formId: { type: "number", description: "Form ID" },
          fieldId: { type: "number", description: "Field ID to delete" },
        },
        required: ["formId", "fieldId"],
      },
    },
    {
      name: "mautic_delete_form_action",
      description: "Delete a specific action from a form.",
      inputSchema: {
        type: "object",
        properties: {
          formId: { type: "number", description: "Form ID" },
          actionId: { type: "number", description: "Action ID to delete" },
        },
        required: ["formId", "actionId"],
      },
    },

    // Form submissions by contact
    {
      name: "mautic_get_form_submissions_by_contact",
      description: "Get all form submissions for a specific contact on a specific form.",
      inputSchema: {
        type: "object",
        properties: {
          formId: { type: "number", description: "Form ID" },
          contactId: { type: "number", description: "Contact ID" },
          limit: { type: "number", default: 25 },
          start: { type: "number", default: 0 },
        },
        required: ["formId", "contactId"],
      },
    },

    // Email reply tracking
    {
      name: "mautic_record_email_reply",
      description: "Record that a contact replied to an email, using the tracking hash from email_stats. This updates engagement metrics.",
      inputSchema: {
        type: "object",
        properties: {
          trackingHash: { type: "string", description: "The tracking hash from email_stats for the sent email" },
        },
        required: ["trackingHash"],
      },
    },

    // Contact merge (composite operation)
    {
      name: "mautic_merge_contacts",
      description: "Merge two contacts into one. Fetches both contacts, merges their data (target wins on conflicts, fills empty target fields from source), updates the target, and deletes the source. Note: this is a composite operation — Mautic v7 has no native merge API endpoint.",
      inputSchema: {
        type: "object",
        properties: {
          targetId: { type: "number", description: "The contact ID to keep (winner)" },
          sourceId: { type: "number", description: "The contact ID to merge from and then delete (loser)" },
        },
        required: ["targetId", "sourceId"],
      },
    },

    // ── v1.7.0 NEW TOOLS ─────────────────────────────────────────
    {
      name: "mautic_track_custom_event",
      description: "Track a custom event for a contact via the /mtc/event/track endpoint. This is a public endpoint (no auth required) used for custom behavioral tracking. The event can trigger campaign decisions. Contact is identified by email or Mautic tracking ID.",
      inputSchema: {
        type: "object",
        properties: {
          contactEmail: { type: "string", description: "Contact email to associate the event with" },
          eventName: { type: "string", description: "Custom event name (e.g. 'video_watched', 'trial_started')" },
          eventData: { type: "object", description: "Additional event data as key-value pairs" },
          contactFields: { type: "object", description: "Contact fields to update alongside the event (e.g. {firstname: 'John'})" },
        },
        required: ["contactEmail", "eventName"],
      },
    },
    {
      name: "mautic_campaign_force_reentry",
      description: "Force a contact to re-enter a campaign by removing them and immediately re-adding them. Useful for re-triggering nurture sequences, onboarding flows, or retry logic. This is a composite operation (remove + add).",
      inputSchema: {
        type: "object",
        properties: {
          campaignId: { type: "number", description: "Campaign ID" },
          contactId: { type: "number", description: "Contact ID to force re-entry" },
        },
        required: ["campaignId", "contactId"],
      },
    },
    {
      name: "mautic_get_stats_table_columns",
      description: "Discover available columns for any stats table by fetching a minimal sample. Returns column names and sample values so you know what fields to filter on with mautic_get_stat. Useful for exploring unfamiliar stat tables.",
      inputSchema: {
        type: "object",
        properties: {
          table: { type: "string", description: "Stats table name (e.g. 'email_stats', 'page_hits', 'form_submissions')" },
        },
        required: ["table"],
      },
    },
    {
      name: "mautic_contact_gdpr_erase",
      description: "GDPR right-to-erasure: blank all personal data fields on a contact while keeping the contact record for audit trail. Uses overwriteWithBlank to actually clear field values. Blanks: firstname, lastname, email, phone, mobile, address1, address2, city, state, zipcode, country, company, position, title, fax, website, facebook, twitter, linkedin, instagram, skype.",
      inputSchema: {
        type: "object",
        properties: {
          contactId: { type: "number", description: "Contact ID to erase personal data from" },
          additionalFields: { type: "array", items: { type: "string" }, description: "Additional custom field aliases to blank (optional)" },
        },
        required: ["contactId"],
      },
    },

    // ── v1.6.1 ─────────────────────────────────────────────────
    {
      name: "mautic_generate_tracking_pixel_url",
      description: "Generate a Mautic tracking pixel URL (/mtracking.gif) for synthetic page hit injection. Supports tag manipulation: prefix tag with '-' to remove (e.g. '-ColdLead'). The pixel endpoint is public (no auth). Returns URL, HTML tag, and raw params.",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", description: "Page URL to record the hit for" },
          contactEmail: { type: "string", description: "Contact email to associate the hit with (Mautic uses cookies/IP if omitted)" },
          pageTitle: { type: "string", description: "Page title to record" },
          referrer: { type: "string", description: "Referrer URL" },
          language: { type: "string", description: "Contact language" },
          contactTags: { type: "string", description: "Comma-separated tags to add/remove. Prefix with '-' to remove, e.g. 'HighValue,-ColdLead,Engaged'" },
          customParams: { type: "object", description: "Custom UTM or other tracking parameters to include" },
        },
      },
    },

    // SMS endpoints
    {
      name: "mautic_list_sms",
      description: "List SMS/text messages. Requires SMS transport plugin to be configured (e.g. Twilio).",
      inputSchema: {
        type: "object",
        properties: {
          search: { type: "string" },
          limit: { type: "number", default: 10 },
          start: { type: "number", default: 0 },
        },
      },
    },
    {
      name: "mautic_get_sms",
      description: "Get an SMS message by ID.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "mautic_create_sms",
      description: "Create a new SMS message.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          message: { type: "string", description: "The SMS body text" },
          isPublished: { type: "boolean" },
          smsType: { type: "string", enum: ["template", "list"], description: "Type: template (transactional) or list (broadcast)" },
        },
        required: ["name", "message"],
      },
    },
    {
      name: "mautic_send_sms_to_contact",
      description: "Send an SMS to a specific contact.",
      inputSchema: {
        type: "object",
        properties: {
          smsId: { type: "number", description: "SMS template ID" },
          contactId: { type: "number", description: "Contact ID to send to" },
        },
        required: ["smsId", "contactId"],
      },
    },

    // Notifications
    {
      name: "mautic_list_notifications",
      description: "List web push notifications.",
      inputSchema: {
        type: "object",
        properties: {
          search: { type: "string" },
          limit: { type: "number", default: 10 },
          start: { type: "number", default: 0 },
        },
      },
    },
    {
      name: "mautic_get_notification",
      description: "Get a notification by ID.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },

    // Marketing Messages
    {
      name: "mautic_list_messages",
      description: "List marketing messages (multi-channel message templates).",
      inputSchema: {
        type: "object",
        properties: {
          search: { type: "string" },
          limit: { type: "number", default: 10 },
          start: { type: "number", default: 0 },
        },
      },
    },
    {
      name: "mautic_get_message",
      description: "Get a marketing message by ID.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },

    // Point action types
    {
      name: "mautic_get_point_action_types",
      description: "Get all available point action types. Returns the types you can use when creating point actions.",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },

    // ── v1.3.0 NEW TOOLS ─────────────────────────────────────

    // UTM Add
    {
      name: "mautic_add_contact_utm",
      description: "Add UTM tags to a contact. Provide UTM parameters (utm_campaign, utm_source, utm_medium, utm_content, utm_term).",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number", description: "Contact ID" },
          utm_campaign: { type: "string" },
          utm_source: { type: "string" },
          utm_medium: { type: "string" },
          utm_content: { type: "string" },
          utm_term: { type: "string" },
        },
        required: ["id"],
      },
    },

    // Batch edit contacts
    {
      name: "mautic_batch_edit_contacts",
      description: "Batch edit multiple contacts at once. Provide an array of objects each with an id and fields to update.",
      inputSchema: {
        type: "object",
        properties: {
          contacts: {
            type: "array",
            items: { type: "object" },
            description: "Array of contact objects, each must have an 'id' field plus fields to update",
          },
        },
        required: ["contacts"],
      },
    },

    // SMS update/delete
    {
      name: "mautic_update_sms",
      description: "Update an existing SMS/text message",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          name: { type: "string" },
          message: { type: "string" },
          isPublished: { type: "boolean" },
          language: { type: "string" },
          publishUp: { type: "string" },
          publishDown: { type: "string" },
        },
        required: ["id"],
      },
    },
    {
      name: "mautic_delete_sms",
      description: "Delete an SMS/text message",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },

    // Notification create/update/delete
    {
      name: "mautic_create_notification",
      description: "Create a new web push notification",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          heading: { type: "string" },
          message: { type: "string" },
          url: { type: "string" },
          isPublished: { type: "boolean" },
          language: { type: "string" },
        },
        required: ["name", "heading", "message"],
      },
    },
    {
      name: "mautic_update_notification",
      description: "Update an existing web push notification",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          name: { type: "string" },
          heading: { type: "string" },
          message: { type: "string" },
          url: { type: "string" },
          isPublished: { type: "boolean" },
          language: { type: "string" },
        },
        required: ["id"],
      },
    },
    {
      name: "mautic_delete_notification",
      description: "Delete a web push notification",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },

    // Message (Marketing Messages) create/update/delete
    {
      name: "mautic_create_message",
      description: "Create a new marketing message (multi-channel message that selects the best channel per contact)",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          description: { type: "string" },
          isPublished: { type: "boolean" },
          channels: { type: "object", description: "Channel configuration object" },
        },
        required: ["name"],
      },
    },
    {
      name: "mautic_update_message",
      description: "Update an existing marketing message",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          name: { type: "string" },
          description: { type: "string" },
          isPublished: { type: "boolean" },
          channels: { type: "object" },
        },
        required: ["id"],
      },
    },
    {
      name: "mautic_delete_message",
      description: "Delete a marketing message",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },

    // Role create/update/delete
    {
      name: "mautic_create_role",
      description: "Create a new user role with permissions. Use rawPermissions to set granular permissions (e.g. {\"lead:leads\": [\"viewown\",\"editown\",\"create\"], \"email:emails\": [\"full\"]})",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          description: { type: "string" },
          isAdmin: { type: "boolean", description: "Full system access bypass" },
          rawPermissions: { type: "object", description: "Permission map: bundle:level -> array of permission strings" },
        },
        required: ["name"],
      },
    },
    {
      name: "mautic_update_role",
      description: "Update an existing user role and its permissions",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          name: { type: "string" },
          description: { type: "string" },
          isAdmin: { type: "boolean" },
          rawPermissions: { type: "object" },
        },
        required: ["id"],
      },
    },
    {
      name: "mautic_delete_role",
      description: "Delete a user role",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },

    // Point trigger create/update/delete
    {
      name: "mautic_create_point_trigger",
      description: "Create a new point trigger (fires events when contacts reach a point threshold)",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          description: { type: "string" },
          points: { type: "number", description: "Point threshold to trigger" },
          color: { type: "string" },
          events: { type: "array", items: { type: "object" }, description: "Array of trigger event definitions" },
          isPublished: { type: "boolean" },
        },
        required: ["name", "points"],
      },
    },
    {
      name: "mautic_update_point_trigger",
      description: "Update an existing point trigger",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          name: { type: "string" },
          description: { type: "string" },
          points: { type: "number" },
          color: { type: "string" },
          events: { type: "array", items: { type: "object" } },
          isPublished: { type: "boolean" },
        },
        required: ["id"],
      },
    },
    {
      name: "mautic_delete_point_trigger",
      description: "Delete a point trigger",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },

    // Point action create/update/delete
    {
      name: "mautic_create_point_action",
      description: "Create a new point action (awards points when contacts perform specific actions). Use get_point_action_types to see available types.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          description: { type: "string" },
          type: { type: "string", description: "Action type from get_point_action_types" },
          delta: { type: "number", description: "Points to award (positive) or subtract (negative)" },
          properties: { type: "object", description: "Type-specific properties" },
          isPublished: { type: "boolean" },
        },
        required: ["name", "type", "delta"],
      },
    },
    {
      name: "mautic_update_point_action",
      description: "Update an existing point action",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          name: { type: "string" },
          description: { type: "string" },
          type: { type: "string" },
          delta: { type: "number" },
          properties: { type: "object" },
          isPublished: { type: "boolean" },
        },
        required: ["id"],
      },
    },
    {
      name: "mautic_delete_point_action",
      description: "Delete a point action",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },

    // ── v1.4.0 NEW TOOLS ─────────────────────────────────────

    // Stats wrappers — focused analytics tools wrapping /api/stats/{table}
    {
      name: "mautic_get_page_hit_stats",
      description: "Get landing page / page hit statistics. Filter by page_id, lead_id, date_hit, url, country, city. Uses the stats endpoint for raw analytics.",
      inputSchema: {
        type: "object",
        properties: {
          pageId: { type: "number", description: "Filter by page ID" },
          leadId: { type: "number", description: "Filter by contact/lead ID" },
          dateFrom: { type: "string", description: "Filter hits from this date (YYYY-MM-DD)" },
          dateTo: { type: "string", description: "Filter hits up to this date (YYYY-MM-DD)" },
          url: { type: "string", description: "Filter by URL (use 'like' matching)" },
          country: { type: "string", description: "Filter by country" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "date_hit" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_form_submission_stats",
      description: "Get form submission statistics from the stats table. Filter by form_id, lead_id, date_submitted.",
      inputSchema: {
        type: "object",
        properties: {
          formId: { type: "number", description: "Filter by form ID" },
          leadId: { type: "number", description: "Filter by contact/lead ID" },
          dateFrom: { type: "string", description: "Submissions from this date" },
          dateTo: { type: "string", description: "Submissions up to this date" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "date_submitted" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_sms_stats",
      description: "Get SMS/text message delivery statistics. Filter by sms_id, lead_id, date_sent.",
      inputSchema: {
        type: "object",
        properties: {
          smsId: { type: "number", description: "Filter by SMS message ID" },
          leadId: { type: "number", description: "Filter by contact/lead ID" },
          dateFrom: { type: "string" },
          dateTo: { type: "string" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "date_sent" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_asset_download_stats",
      description: "Get asset download statistics. Filter by asset_id, lead_id, date_download.",
      inputSchema: {
        type: "object",
        properties: {
          assetId: { type: "number", description: "Filter by asset ID" },
          leadId: { type: "number", description: "Filter by contact/lead ID" },
          dateFrom: { type: "string" },
          dateTo: { type: "string" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "date_download" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_point_change_log",
      description: "Get point change history for contacts. Filter by lead_id to see how a contact earned/lost points over time.",
      inputSchema: {
        type: "object",
        properties: {
          leadId: { type: "number", description: "Filter by contact/lead ID" },
          dateFrom: { type: "string" },
          dateTo: { type: "string" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "date_added" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_dnc_list",
      description: "Get Do Not Contact records across all channels. Filter by lead_id, channel (email/sms), reason. Useful for compliance auditing.",
      inputSchema: {
        type: "object",
        properties: {
          leadId: { type: "number", description: "Filter by contact/lead ID" },
          channel: { type: "string", description: "Filter by channel (email, sms)" },
          reason: { type: "number", description: "1=contacted, 2=unsubscribed, 3=bounced, 4=manual" },
          dateFrom: { type: "string" },
          dateTo: { type: "string" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "date_added" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },

    // Email A/B variant results
    {
      name: "mautic_get_email_ab_results",
      description: "Get A/B test variant results for an email. Returns the parent email and all variants with their sent/read/click counts and winner status.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number", description: "Email ID (parent or variant)" },
        },
        required: ["id"],
      },
    },

    // API v2 Projects (new in Mautic 7)
    {
      name: "mautic_list_projects",
      description: "List projects (Mautic v7 API Platform v2 endpoint). Projects allow organizational siloing of resources.",
      inputSchema: {
        type: "object",
        properties: {
          page: { type: "number", default: 1 },
          itemsPerPage: { type: "number", default: 30 },
        },
      },
    },
    {
      name: "mautic_get_project",
      description: "Get a project by ID (Mautic v7 API Platform v2 endpoint).",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },

    // ── v1.5.0 NEW TOOLS ─────────────────────────────────────

    // CSV import composite tool
    {
      name: "mautic_import_contacts_csv",
      description: "Import contacts from CSV text. Parses the CSV and batch-creates contacts via /api/contacts/batch/new in chunks. First row must be headers (field aliases). No CSV upload API exists in Mautic — this is the recommended workaround.",
      inputSchema: {
        type: "object",
        properties: {
          csv: { type: "string", description: "Raw CSV text (first row = headers, comma-separated)" },
          delimiter: { type: "string", default: ",", description: "Field delimiter (default: comma)" },
          batchSize: { type: "number", default: 100, description: "Contacts per batch (50-200 recommended)" },
        },
        required: ["csv"],
      },
    },

    // Permissions diagnostics composite tool
    {
      name: "mautic_diagnose_permissions",
      description: "Diagnose API permissions: returns the authenticated user, their role, and all granted permissions. Useful for debugging 403 errors.",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },

    // Tag update
    {
      name: "mautic_update_tag",
      description: "Update a tag (rename)",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          tag: { type: "string", description: "New tag name" },
        },
        required: ["id", "tag"],
      },
    },

    // User CUD
    {
      name: "mautic_create_user",
      description: "Create a new Mautic user",
      inputSchema: {
        type: "object",
        properties: {
          firstName: { type: "string" },
          lastName: { type: "string" },
          email: { type: "string" },
          username: { type: "string" },
          plainPassword: { type: "object", properties: { password: { type: "string" }, confirm: { type: "string" } }, description: "Password object with password and confirm fields" },
          role: { type: "number", description: "Role ID to assign" },
          isPublished: { type: "boolean" },
        },
        required: ["firstName", "lastName", "email", "username", "plainPassword"],
      },
    },
    {
      name: "mautic_update_user",
      description: "Update an existing Mautic user",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "number" },
          firstName: { type: "string" },
          lastName: { type: "string" },
          email: { type: "string" },
          username: { type: "string" },
          role: { type: "number" },
          isPublished: { type: "boolean" },
        },
        required: ["id"],
      },
    },
    {
      name: "mautic_delete_user",
      description: "Delete a Mautic user",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },

    // Dashboard data by type (enhanced with time-series support)
    {
      name: "mautic_get_dashboard_data_by_type",
      description: "Get dashboard widget data with time-series support. Types: created.leads.in.time, emails.in.time, page.hits.in.time, emails.sent.in.time, recent.activity, upcoming.emails, top.lists, popular.assets, created.leads, sent.emails, open.rate, click.rate, new.returning.leads. Use timeUnit for granularity.",
      inputSchema: {
        type: "object",
        properties: {
          type: { type: "string", description: "Dashboard widget type (e.g. 'created.leads.in.time', 'emails.in.time')" },
          dateFrom: { type: "string", description: "Start date (YYYY-MM-DD)" },
          dateTo: { type: "string", description: "End date (YYYY-MM-DD)" },
          timeUnit: { type: "string", enum: ["Y", "m", "W", "d", "H"], description: "Time granularity: Y=yearly, m=monthly, W=weekly, d=daily, H=hourly" },
        },
        required: ["type"],
      },
    },

    // More stats wrappers
    {
      name: "mautic_get_stage_change_log",
      description: "Get stage change history for contacts. Track when contacts moved between stages.",
      inputSchema: {
        type: "object",
        properties: {
          leadId: { type: "number" },
          stageId: { type: "number" },
          dateFrom: { type: "string" },
          dateTo: { type: "string" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "date_added" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_email_click_stats",
      description: "Get email/page URL click tracking data from channel_url_trackables. Shows which links contacts clicked.",
      inputSchema: {
        type: "object",
        properties: {
          channelId: { type: "number", description: "Email or channel ID" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "unique_hits" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_campaign_membership",
      description: "Get campaign membership data (which contacts are in which campaigns, when added, if manually removed).",
      inputSchema: {
        type: "object",
        properties: {
          campaignId: { type: "number" },
          leadId: { type: "number" },
          manuallyRemoved: { type: "boolean" },
          dateFrom: { type: "string" },
          dateTo: { type: "string" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "date_added" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_segment_membership",
      description: "Get segment membership data (which contacts are in which segments).",
      inputSchema: {
        type: "object",
        properties: {
          segmentId: { type: "number", description: "Filter by segment (leadlist_id)" },
          leadId: { type: "number" },
          manuallyRemoved: { type: "boolean" },
          dateFrom: { type: "string" },
          dateTo: { type: "string" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "date_added" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_webhook_log",
      description: "Get webhook delivery logs. Useful for debugging webhook failures and monitoring delivery status.",
      inputSchema: {
        type: "object",
        properties: {
          webhookId: { type: "number", description: "Filter by webhook ID" },
          dateFrom: { type: "string" },
          dateTo: { type: "string" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "date_added" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_contact_event_log",
      description: "Get contact-level event log entries from lead_event_log. Generic contact events beyond the timeline endpoint.",
      inputSchema: {
        type: "object",
        properties: {
          leadId: { type: "number" },
          bundle: { type: "string", description: "Filter by bundle (e.g. 'lead', 'email', 'campaign')" },
          object: { type: "string", description: "Filter by object type" },
          action: { type: "string", description: "Filter by action" },
          dateFrom: { type: "string" },
          dateTo: { type: "string" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "date_added" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    // ── v1.6.0 STATS WRAPPERS ─────────────────────────────────
    {
      name: "mautic_get_email_stats_devices",
      description: "Get email open device statistics (mobile, desktop, tablet). Filter by email_stat_id, device, device_os_name, device_brand.",
      inputSchema: {
        type: "object",
        properties: {
          emailStatId: { type: "number", description: "Filter by email stat ID" },
          device: { type: "string", description: "Filter by device type (e.g. desktop, smartphone)" },
          deviceOsName: { type: "string", description: "Filter by OS name" },
          deviceBrand: { type: "string", description: "Filter by device brand" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "id" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_email_stat_replies",
      description: "Get email reply tracking data. Filter by stat_id, date_replied.",
      inputSchema: {
        type: "object",
        properties: {
          statId: { type: "number", description: "Filter by email stat ID" },
          dateFrom: { type: "string" },
          dateTo: { type: "string" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "date_replied" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_contact_utmtags_stats",
      description: "Get UTM tag history for contacts. Filter by lead_id, utm_campaign, utm_source, utm_medium.",
      inputSchema: {
        type: "object",
        properties: {
          leadId: { type: "number", description: "Filter by contact/lead ID" },
          utmCampaign: { type: "string", description: "Filter by UTM campaign name" },
          utmSource: { type: "string", description: "Filter by UTM source" },
          utmMedium: { type: "string", description: "Filter by UTM medium" },
          dateFrom: { type: "string" },
          dateTo: { type: "string" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "date_added" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_contact_devices_stats",
      description: "Get contact device fingerprinting data (browsers, devices, OS). Filter by lead_id, device, device_os_name, device_brand.",
      inputSchema: {
        type: "object",
        properties: {
          leadId: { type: "number", description: "Filter by contact/lead ID" },
          device: { type: "string", description: "Filter by device type" },
          deviceOsName: { type: "string", description: "Filter by OS name" },
          deviceBrand: { type: "string", description: "Filter by device brand" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "date_added" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_contact_frequency_rules",
      description: "Get contact communication frequency rules. Shows channel preferences and frequency limits per contact.",
      inputSchema: {
        type: "object",
        properties: {
          leadId: { type: "number", description: "Filter by contact/lead ID" },
          channel: { type: "string", description: "Filter by channel (email, sms, notification)" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "id" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_contact_categories",
      description: "Get contact category subscriptions. Shows which categories contacts have opted into.",
      inputSchema: {
        type: "object",
        properties: {
          leadId: { type: "number", description: "Filter by contact/lead ID" },
          categoryId: { type: "number", description: "Filter by category ID" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "id" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_contact_companies_change_log",
      description: "Get company association history for contacts. Track when contacts joined or left companies.",
      inputSchema: {
        type: "object",
        properties: {
          leadId: { type: "number", description: "Filter by contact/lead ID" },
          companyId: { type: "number", description: "Filter by company ID" },
          type: { type: "string", description: "Filter by type" },
          dateFrom: { type: "string" },
          dateTo: { type: "string" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "date_added" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_companies_contacts_stats",
      description: "Get company-contact association data. Query which contacts belong to which companies.",
      inputSchema: {
        type: "object",
        properties: {
          companyId: { type: "number", description: "Filter by company ID" },
          leadId: { type: "number", description: "Filter by contact/lead ID" },
          isPrimary: { type: "number", description: "Filter by primary company (0 or 1)" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "id" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_channel_url_trackables",
      description: "Get URL click tracking statistics across channels. Track which links contacts clicked.",
      inputSchema: {
        type: "object",
        properties: {
          channelId: { type: "number", description: "Filter by channel ID (e.g. email ID)" },
          channel: { type: "string", description: "Filter by channel type (e.g. email)" },
          redirectId: { type: "number", description: "Filter by redirect/URL ID" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "id" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_video_hits",
      description: "Get video interaction tracking data. Track video plays, watch duration, and engagement.",
      inputSchema: {
        type: "object",
        properties: {
          leadId: { type: "number", description: "Filter by contact/lead ID" },
          url: { type: "string", description: "Filter by video URL (like matching)" },
          dateFrom: { type: "string" },
          dateTo: { type: "string" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "date_hit" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_page_redirects",
      description: "Get redirect tracking data. Monitor redirect URL performance and click-through counts.",
      inputSchema: {
        type: "object",
        properties: {
          redirectId: { type: "number", description: "Filter by redirect ID" },
          url: { type: "string", description: "Filter by URL (like matching)" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "id" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_ip_addresses",
      description: "Get IP address tracking data. Useful for geolocation and IP-based analytics.",
      inputSchema: {
        type: "object",
        properties: {
          ipAddress: { type: "string", description: "Filter by IP address (like matching)" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "id" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_dynamic_content_lead_data",
      description: "Get per-contact dynamic content personalization data. See which dynamic content was shown to which contacts.",
      inputSchema: {
        type: "object",
        properties: {
          leadId: { type: "number", description: "Filter by contact/lead ID" },
          dynamicContentId: { type: "number", description: "Filter by dynamic content ID" },
          dateFrom: { type: "string" },
          dateTo: { type: "string" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "date_added" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_dynamic_content_stats",
      description: "Get dynamic content performance metrics. Track impressions, clicks, and conversions per dynamic content item.",
      inputSchema: {
        type: "object",
        properties: {
          dynamicContentId: { type: "number", description: "Filter by dynamic content ID" },
          leadId: { type: "number", description: "Filter by contact/lead ID" },
          dateFrom: { type: "string" },
          dateTo: { type: "string" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "date_sent" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_focus_stats",
      description: "Get focus item (pop-up/bar) performance data. Track impressions, clicks, and conversions.",
      inputSchema: {
        type: "object",
        properties: {
          focusId: { type: "number", description: "Filter by focus item ID" },
          leadId: { type: "number", description: "Filter by contact/lead ID" },
          dateFrom: { type: "string" },
          dateTo: { type: "string" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "id" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_point_lead_action_log",
      description: "Get point action execution history. Shows which point-awarding actions were triggered for contacts.",
      inputSchema: {
        type: "object",
        properties: {
          leadId: { type: "number", description: "Filter by contact/lead ID" },
          pointId: { type: "number", description: "Filter by point action ID" },
          dateFrom: { type: "string" },
          dateTo: { type: "string" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "date_fired" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_point_lead_event_log",
      description: "Get point trigger event history. Shows which point triggers fired for contacts.",
      inputSchema: {
        type: "object",
        properties: {
          leadId: { type: "number", description: "Filter by contact/lead ID" },
          eventId: { type: "number", description: "Filter by trigger event ID" },
          dateFrom: { type: "string" },
          dateTo: { type: "string" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "date_fired" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_stage_lead_action_log",
      description: "Get stage action execution log. Track when stage actions were triggered for contacts.",
      inputSchema: {
        type: "object",
        properties: {
          leadId: { type: "number", description: "Filter by contact/lead ID" },
          stageId: { type: "number", description: "Filter by stage ID" },
          dateFrom: { type: "string" },
          dateTo: { type: "string" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "date_fired" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    {
      name: "mautic_get_push_notification_stats",
      description: "Get web push notification delivery and engagement metrics. Filter by notification_id, lead_id.",
      inputSchema: {
        type: "object",
        properties: {
          notificationId: { type: "number", description: "Filter by notification ID" },
          leadId: { type: "number", description: "Filter by contact/lead ID" },
          dateFrom: { type: "string" },
          dateTo: { type: "string" },
          limit: { type: "number", default: 50 },
          start: { type: "number", default: 0 },
          orderBy: { type: "string", default: "date_sent" },
          orderByDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
        },
      },
    },
    // ── v1.6.0 ACTION ENDPOINTS ─────────────────────────────────
    {
      name: "mautic_send_notification_to_contact",
      description: "Send a web push notification to a specific contact.",
      inputSchema: {
        type: "object",
        properties: {
          notificationId: { type: "number", description: "Notification ID to send" },
          contactId: { type: "number", description: "Contact ID to send to" },
        },
        required: ["notificationId", "contactId"],
      },
    },
    {
      name: "mautic_send_message_to_contact",
      description: "Send a marketing message (multi-channel) to a specific contact. Mautic selects the best channel (email, SMS, notification) based on contact preferences.",
      inputSchema: {
        type: "object",
        properties: {
          messageId: { type: "number", description: "Marketing message ID to send" },
          contactId: { type: "number", description: "Contact ID to send to" },
        },
        required: ["messageId", "contactId"],
      },
    },
    // ── v1.6.0 FORM MANAGEMENT ──────────────────────────────────
    {
      name: "mautic_create_form_field",
      description: "Add a field to a form. Common types: text, email, tel, select, checkboxgroup, radiogrp, hidden, captcha, button. NOTE: Some Mautic versions may not support this standalone endpoint (404) — in that case, include fields in the form create/update payload instead.",
      inputSchema: {
        type: "object",
        properties: {
          formId: { type: "number", description: "Form ID to add the field to" },
          label: { type: "string", description: "Field label" },
          type: { type: "string", description: "Field type (text, email, tel, select, checkboxgroup, radiogrp, hidden, captcha, button)" },
          alias: { type: "string", description: "Field alias (auto-generated from label if omitted)" },
          defaultValue: { type: "string" },
          isRequired: { type: "boolean" },
          validationMessage: { type: "string" },
          order: { type: "number", description: "Display order position" },
          properties: { type: "object", description: "Type-specific properties (e.g. list options for select fields)" },
          leadField: { type: "string", description: "Map to contact field alias for auto-population" },
        },
        required: ["formId", "label", "type"],
      },
    },
    {
      name: "mautic_create_form_action",
      description: "Add a post-submission action to a form. Common types: lead.pointschange, form.repost, email.send.lead, lead.addtosegment. NOTE: Some Mautic versions may not support this standalone endpoint (404) — in that case, include actions in the form create/update payload instead.",
      inputSchema: {
        type: "object",
        properties: {
          formId: { type: "number", description: "Form ID to add the action to" },
          name: { type: "string", description: "Action name" },
          type: { type: "string", description: "Action type (e.g. lead.pointschange, form.repost, email.send.lead)" },
          order: { type: "number", description: "Execution order" },
          properties: { type: "object", description: "Type-specific properties (e.g. email ID for email.send.lead)" },
        },
        required: ["formId", "name", "type"],
      },
    },
    // ── v1.6.0 BATCH OPERATIONS ─────────────────────────────────
    {
      name: "mautic_batch_remove_contacts_from_segment",
      description: "Remove multiple contacts from a segment in one call. Counterpart to batch add.",
      inputSchema: {
        type: "object",
        properties: {
          segmentId: { type: "number", description: "Segment ID" },
          contactIds: { type: "array", items: { type: "number" }, description: "Array of contact IDs to remove" },
        },
        required: ["segmentId", "contactIds"],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  try {
    switch (name) {
      // ── CONTACTS ────────────────────────────────────────────
      case "mautic_list_contacts": {
        const input = contactListSchema.parse(args ?? {});
        // Auto-convert camelCase orderBy to snake_case (Mautic 500s on e.g. "lastActive")
        let orderByFixed = input.orderBy;
        if (orderByFixed) {
          orderByFixed = orderByFixed.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
        }
        return ok(await mauticRequest(`/api/contacts${qs(stripUndefined({
          search: input.search,
          limit: input.limit,
          start: input.start,
          orderBy: orderByFixed,
          orderByDir: input.orderByDir,
          publishedOnly: input.publishedOnly,
          minimal: input.minimal,
          where: input.where,
          order: input.order,
          select: input.select,
        }))}`));
      }

      case "mautic_get_contact": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/contacts/${input.id}`));
      }

      case "mautic_get_contact_by_email": {
        const input = z.object({ email: z.string().email() }).parse(args ?? {});
        return ok(await mauticRequest(`/api/contacts${qs({
          search: `email:${input.email}`,
          limit: 5,
          start: 0,
        })}`));
      }

      case "mautic_list_contact_fields": {
        return ok(await mauticRequest(`/api/contacts/list/fields`));
      }

      case "mautic_create_contact": {
        const input = z.object({ fields: z.any() }).parse(args ?? {});
        return ok(await mauticRequest(`/api/contacts/new`, {
          method: "POST",
          body: JSON.stringify(input.fields),
        }));
      }

      case "mautic_update_contact": {
        const input = z.object({
          id: z.number().int().positive(),
          fields: z.any(),
          overwriteWithBlank: z.boolean().optional(),
        }).parse(args ?? {});
        const payload = { ...input.fields };
        if (input.overwriteWithBlank) payload.overwriteWithBlank = true;
        return ok(await mauticRequest(`/api/contacts/${input.id}/edit`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        }));
      }

      case "mautic_delete_contact": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/contacts/${input.id}/delete`, {
          method: "DELETE",
        }));
      }

      case "mautic_get_contact_events": {
        const input = z.object({
          id: z.number().int().positive(),
          page: z.number().int().positive().optional().default(1),
          limit: z.number().int().positive().optional().default(20),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          includeEvents: z.array(z.string()).optional(),
          excludeEvents: z.array(z.string()).optional(),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const params = new URLSearchParams();
        params.set("page", String(input.page));
        params.set("limit", String(input.limit));
        if (input.dateFrom) params.set("dateFrom", input.dateFrom);
        if (input.dateTo) params.set("dateTo", input.dateTo);
        if (input.orderByDir) params.set("orderByDir", input.orderByDir);
        if (input.includeEvents?.length) {
          for (const evt of input.includeEvents) params.append("filters[includeEvents][]", evt);
        }
        if (input.excludeEvents?.length) {
          for (const evt of input.excludeEvents) params.append("filters[excludeEvents][]", evt);
        }
        return ok(await mauticRequest(`/api/contacts/${input.id}/activity?${params.toString()}`));
      }

      case "mautic_get_bulk_activity": {
        const input = z.object({
          search: z.string().optional(),
          limit: z.number().int().positive().optional().default(25),
          start: z.number().int().nonnegative().optional().default(0),
          page: z.number().int().positive().optional().default(1),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          includeEvents: z.array(z.string()).optional(),
          excludeEvents: z.array(z.string()).optional(),
          orderBy: z.string().optional().default("timestamp"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const params = stripUndefined({
          search: input.search,
          limit: input.limit,
          start: input.start,
          page: input.page,
          dateFrom: input.dateFrom,
          dateTo: input.dateTo,
          orderBy: input.orderBy,
          orderByDir: input.orderByDir,
        });
        // Build the includeEvents/excludeEvents filter params
        const urlParams = new URLSearchParams();
        for (const [k, v] of Object.entries(params)) {
          urlParams.set(k, String(v));
        }
        if (input.includeEvents) {
          for (const evt of input.includeEvents) {
            urlParams.append("filters[includeEvents][]", evt);
          }
        }
        if (input.excludeEvents) {
          for (const evt of input.excludeEvents) {
            urlParams.append("filters[excludeEvents][]", evt);
          }
        }
        const queryStr = urlParams.toString();
        return ok(await mauticRequest(`/api/contacts/activity${queryStr ? `?${queryStr}` : ""}`));
      }

      case "mautic_list_contact_owners": {
        return ok(await mauticRequest(`/api/contacts/list/owners`));
      }

      case "mautic_assign_contact_owner": {
        const input = z.object({
          contactId: z.number().int().positive(),
          ownerId: z.number().int().positive(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/contacts/${input.contactId}/edit`, {
          method: "PATCH",
          body: JSON.stringify({ owner: input.ownerId }),
        }));
      }

      case "mautic_get_contact_segments": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/contacts/${input.id}/segments`));
      }

      case "mautic_get_contact_campaigns": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/contacts/${input.id}/campaigns`));
      }

      case "mautic_get_contact_companies": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/contacts/${input.id}/companies`));
      }

      case "mautic_remove_contact_utm": {
        const input = z.object({
          contactId: z.number().int().positive(),
          utmId: z.number().int().positive(),
        }).parse(args ?? {});
        return ok(await mauticRequest(
          `/api/contacts/${input.contactId}/utm/${input.utmId}/remove`,
          { method: "POST" }
        ));
      }

      // ── DO NOT CONTACT (DNC) ────────────────────────────────
      case "mautic_add_contact_dnc": {
        const input = z.object({
          id: z.number().int().positive(),
          channel: z.string().optional().default("email"),
          reason: z.number().int().optional().default(3),
          comments: z.string().optional(),
        }).parse(args ?? {});
        return ok(await mauticRequest(
          `/api/contacts/${input.id}/dnc/${input.channel}/add`,
          {
            method: "POST",
            body: JSON.stringify({
              reason: input.reason,
              comments: input.comments,
            }),
          }
        ));
      }

      case "mautic_remove_contact_dnc": {
        const input = z.object({
          id: z.number().int().positive(),
          channel: z.string().optional().default("email"),
        }).parse(args ?? {});
        return ok(await mauticRequest(
          `/api/contacts/${input.id}/dnc/${input.channel}/remove`,
          { method: "POST" }
        ));
      }

      // ── CONTACT FIELDS ──────────────────────────────────────
      case "mautic_list_contact_custom_fields": {
        const input = listSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/fields/contact${qs(input)}`));
      }

      case "mautic_create_contact_field": {
        const input = z.object({
          label: z.string(),
          alias: z.string().optional(),
          type: z.string(),
          group: z.string().optional(),
          defaultValue: z.string().optional(),
          isRequired: z.boolean().optional(),
          isPubliclyUpdatable: z.boolean().optional(),
          isUniqueIdentifier: z.boolean().optional(),
          isPublished: z.boolean().optional(),
          order: z.number().int().optional(),
          properties: z.any().optional(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/fields/contact/new`, {
          method: "POST",
          body: JSON.stringify(input),
        }));
      }

      case "mautic_update_contact_field": {
        const input = z.object({
          id: z.number().int().positive(),
          label: z.string().optional(),
          alias: z.string().optional(),
          defaultValue: z.string().optional(),
          isRequired: z.boolean().optional(),
          isPubliclyUpdatable: z.boolean().optional(),
          isUniqueIdentifier: z.boolean().optional(),
          isPublished: z.boolean().optional(),
          order: z.number().int().optional(),
          properties: z.any().optional(),
        }).parse(args ?? {});
        const { id, ...payload } = input;
        return ok(await mauticRequest(`/api/fields/contact/${id}/edit`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        }));
      }

      case "mautic_delete_contact_field": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/fields/contact/${input.id}/delete`, {
          method: "DELETE",
        }));
      }

      // ── COMPANY FIELDS ──────────────────────────────────────
      case "mautic_list_company_fields": {
        const input = listSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/fields/company${qs(input)}`));
      }

      case "mautic_create_company_field": {
        const input = z.object({
          label: z.string(),
          alias: z.string().optional(),
          type: z.string(),
          group: z.string().optional(),
          defaultValue: z.string().optional(),
          isRequired: z.boolean().optional(),
          isPublished: z.boolean().optional(),
          order: z.number().int().optional(),
          properties: z.any().optional(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/fields/company/new`, {
          method: "POST",
          body: JSON.stringify(input),
        }));
      }

      case "mautic_update_company_field": {
        const input = z.object({
          id: z.number().int().positive(),
          label: z.string().optional(),
          alias: z.string().optional(),
          defaultValue: z.string().optional(),
          isRequired: z.boolean().optional(),
          isPublished: z.boolean().optional(),
          order: z.number().int().optional(),
          properties: z.any().optional(),
        }).parse(args ?? {});
        const { id, ...payload } = input;
        return ok(await mauticRequest(`/api/fields/company/${id}/edit`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        }));
      }

      case "mautic_delete_company_field": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/fields/company/${input.id}/delete`, {
          method: "DELETE",
        }));
      }

      // ── SEGMENTS ────────────────────────────────────────────
      case "mautic_list_segments": {
        const input = z.object({
          search: z.string().optional(),
          limit: z.number().int().positive().optional().default(10),
          start: z.number().int().nonnegative().optional().default(0),
          withCounts: z.boolean().optional(),
        }).parse(args ?? {});
        const { withCounts, ...rest } = input;
        const q = qs(rest) + (withCounts ? (qs(rest) ? "&" : "?") + "withCounts=true" : "");
        return ok(await mauticRequest(`/api/segments${q}`));
      }

      case "mautic_get_segment": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/segments/${input.id}`));
      }

      case "mautic_create_segment": {
        const input = z.object({
          name: z.string(),
          alias: z.string().optional(),
          description: z.string().optional(),
          isPublished: z.boolean().optional(),
          isGlobal: z.boolean().optional(),
          isPreferenceCenter: z.boolean().optional(),
          publicName: z.string().optional(),
          filters: z.array(z.object({
            glue: z.string(),
            field: z.string(),
            object: z.string().optional(),
            type: z.string(),
            operator: z.string(),
            properties: z.any().optional(),
          })).optional(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/segments/new`, {
          method: "POST",
          body: JSON.stringify(input),
        }));
      }

      case "mautic_update_segment": {
        const input = z.object({
          id: z.number().int().positive(),
          name: z.string().optional(),
          alias: z.string().optional(),
          description: z.string().optional(),
          isPublished: z.boolean().optional(),
          isGlobal: z.boolean().optional(),
          isPreferenceCenter: z.boolean().optional(),
          publicName: z.string().optional(),
          filters: z.array(z.object({
            glue: z.string(),
            field: z.string(),
            object: z.string().optional(),
            type: z.string(),
            operator: z.string(),
            properties: z.any().optional(),
          })).optional(),
        }).parse(args ?? {});
        const { id, ...payload } = input;
        return ok(await mauticRequest(`/api/segments/${id}/edit`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        }));
      }

      case "mautic_delete_segment": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/segments/${input.id}/delete`, {
          method: "DELETE",
        }));
      }

      case "mautic_add_contact_to_segment": {
        const input = z.object({
          segmentId: z.number().int().positive(),
          contactId: z.number().int().positive(),
        }).parse(args ?? {});
        return ok(await mauticRequest(
          `/api/segments/${input.segmentId}/contact/${input.contactId}/add`,
          { method: "POST" }
        ));
      }

      case "mautic_remove_contact_from_segment": {
        const input = z.object({
          segmentId: z.number().int().positive(),
          contactId: z.number().int().positive(),
        }).parse(args ?? {});
        return ok(await mauticRequest(
          `/api/segments/${input.segmentId}/contact/${input.contactId}/remove`,
          { method: "POST" }
        ));
      }

      case "mautic_batch_add_contacts_to_segment": {
        const input = z.object({
          segmentId: z.number().int().positive(),
          contactIds: z.array(z.number().int().positive()),
        }).parse(args ?? {});
        return ok(await mauticRequest(
          `/api/segments/${input.segmentId}/contacts/add`,
          {
            method: "POST",
            body: JSON.stringify({ ids: input.contactIds }),
          }
        ));
      }

      // ── CAMPAIGNS ───────────────────────────────────────────
      case "mautic_list_campaigns": {
        const input = listSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/campaigns${qs(input)}`));
      }

      case "mautic_get_campaign": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/campaigns/${input.id}`));
      }

      case "mautic_create_campaign": {
        const input = z.object({
          name: z.string(),
          alias: z.string().optional(),
          description: z.string().optional(),
          isPublished: z.boolean().optional(),
          category: z.number().int().positive().optional(),
          events: z.array(z.any()).optional(),
          canvasSettings: z.any().optional(),
          lists: z.array(z.any()).optional(),
          forms: z.array(z.any()).optional(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/campaigns/new`, {
          method: "POST",
          body: JSON.stringify(input),
        }));
      }

      case "mautic_update_campaign": {
        // GET-then-PATCH: Mautic v7 requires events+canvasSettings in every PATCH
        // to avoid "orphaned events" validation errors. We auto-fetch them if not provided.
        const input = z.object({
          id: z.number().int().positive(),
          name: z.string().optional(),
          alias: z.string().optional(),
          description: z.string().optional(),
          isPublished: z.boolean().optional(),
          category: z.number().int().positive().optional(),
          events: z.array(z.any()).optional(),
          canvasSettings: z.any().optional(),
          lists: z.array(z.any()).optional(),
          forms: z.array(z.any()).optional(),
        }).parse(args ?? {});
        const { id, ...payload } = input;
        // If events or canvasSettings not provided, fetch current campaign to preserve them
        if (!payload.events || !payload.canvasSettings) {
          const current = await mauticRequest(`/api/campaigns/${id}`);
          const campaign = current?.campaign || current;
          if (!payload.events && campaign.events) {
            // Convert events object (keyed by id) to array if needed
            payload.events = Array.isArray(campaign.events)
              ? campaign.events
              : Object.values(campaign.events);
          }
          if (!payload.canvasSettings && campaign.canvasSettings) {
            payload.canvasSettings = campaign.canvasSettings;
          }
        }
        return ok(await mauticRequest(`/api/campaigns/${id}/edit`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        }));
      }

      case "mautic_delete_campaign": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/campaigns/${input.id}/delete`, {
          method: "DELETE",
        }));
      }

      case "mautic_add_contact_to_campaign": {
        const input = z.object({
          campaignId: z.number().int().positive(),
          contactId: z.number().int().positive(),
        }).parse(args ?? {});
        return ok(await mauticRequest(
          `/api/campaigns/${input.campaignId}/contact/${input.contactId}/add`,
          { method: "POST" }
        ));
      }

      case "mautic_remove_contact_from_campaign": {
        const input = z.object({
          campaignId: z.number().int().positive(),
          contactId: z.number().int().positive(),
        }).parse(args ?? {});
        return ok(await mauticRequest(
          `/api/campaigns/${input.campaignId}/contact/${input.contactId}/remove`,
          { method: "POST" }
        ));
      }

      case "mautic_get_campaign_events": {
        const input = idSchema.parse(args ?? {});
        const campaign = await mauticRequest(`/api/campaigns/${input.id}`);
        const events = campaign?.campaign?.events || {};
        return ok({ events, total: Object.keys(events).length });
      }

      case "mautic_get_campaign_event": {
        const input = z.object({
          eventId: z.number().int().positive(),
        }).parse(args ?? {});
        // v7: /api/campaigns/events/{id} doesn't exist — extract from campaign GET
        const campaigns = await mauticRequest(`/api/campaigns?limit=100`);
        for (const camp of Object.values(campaigns?.campaigns || {})) {
          const full = await mauticRequest(`/api/campaigns/${camp.id}`);
          const events = full?.campaign?.events || {};
          for (const [eid, event] of Object.entries(events)) {
            if (String(eid) === String(input.eventId) || String(event.id) === String(input.eventId)) {
              return ok({ event, campaign: { id: camp.id, name: camp.name } });
            }
          }
        }
        return ok({ error: "Event not found", eventId: input.eventId });
      }

      case "mautic_clone_campaign": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/campaigns/clone/${input.id}`, {
          method: "POST",
        }));
      }

      case "mautic_export_campaign": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/campaigns/export/${input.id}`));
      }

      case "mautic_import_campaign": {
        const input = z.object({
          campaign: z.any(),
        }).parse(args ?? {});
        // v7 requires ZIP multipart upload — build ZIP containing campaign.json
        const jsonBuf = Buffer.from(JSON.stringify(input.campaign));
        const fname = Buffer.from("campaign.json");
        const crc = crc32(jsonBuf);
        // ZIP local file header + data + central dir + EOCD (no compression)
        const lh = Buffer.alloc(30);
        lh.writeUInt32LE(0x04034b50, 0); // sig
        lh.writeUInt16LE(20, 4); // version
        lh.writeUInt16LE(0, 8); // compression (stored)
        lh.writeUInt32LE(crc, 14);
        lh.writeUInt32LE(jsonBuf.length, 18);
        lh.writeUInt32LE(jsonBuf.length, 22);
        lh.writeUInt16LE(fname.length, 26);
        const cd = Buffer.alloc(46);
        cd.writeUInt32LE(0x02014b50, 0); // sig
        cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6);
        cd.writeUInt16LE(0, 10); // compression
        cd.writeUInt32LE(crc, 16);
        cd.writeUInt32LE(jsonBuf.length, 20);
        cd.writeUInt32LE(jsonBuf.length, 24);
        cd.writeUInt16LE(fname.length, 28);
        const cdOffset = 30 + fname.length + jsonBuf.length;
        cd.writeUInt32LE(0, 42); // local header offset
        const cdSize = 46 + fname.length;
        const eocd = Buffer.alloc(22);
        eocd.writeUInt32LE(0x06054b50, 0);
        eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10);
        eocd.writeUInt32LE(cdSize, 12);
        eocd.writeUInt32LE(cdOffset, 16);
        const zipBuf = Buffer.concat([lh, fname, jsonBuf, cd, fname, eocd]);
        const boundary = `----MauticMCP${Date.now()}`;
        const mpBody = Buffer.concat([
          Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="campaign.zip"\r\nContent-Type: application/zip\r\n\r\n`),
          zipBuf,
          Buffer.from(`\r\n--${boundary}--\r\n`),
        ]);
        return ok(await mauticRequest(`/api/campaigns/import`, {
          method: "POST",
          body: mpBody,
          headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
        }));
      }

      // clone_email and clone_form removed — no such API endpoints in Mautic v7

      case "mautic_preview_email": {
        const input = z.object({
          id: z.number().int().positive(),
          contactId: z.number().int().positive().optional(),
        }).parse(args ?? {});
        const email = await mauticRequest(`/api/emails/${input.id}`);
        const html = email?.email?.customHtml || "";
        return ok({
          id: input.id,
          name: email?.email?.name,
          subject: email?.email?.subject,
          customHtml: html,
          plainText: email?.email?.plainText || null,
          _note: input.contactId
            ? "contactId personalization requires Mautic UI preview; API returns raw template HTML"
            : undefined,
        });
      }

      // ── EMAILS ──────────────────────────────────────────────
      case "mautic_list_emails": {
        const input = listSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/emails${qs(input)}`));
      }

      case "mautic_get_email": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/emails/${input.id}`));
      }

      case "mautic_create_email": {
        const input = z.object({
          name: z.string(),
          subject: z.string(),
          customHtml: z.string(),
          emailType: z.enum(["template", "list"]).optional().default("template"),
          isPublished: z.boolean().optional(),
          template: z.string().optional(),
          language: z.string().optional(),
          category: z.number().int().positive().optional(),
          fromName: z.string().optional(),
          fromAddress: z.string().optional(),
          replyToAddress: z.string().optional(),
          bccAddress: z.string().optional(),
          lists: z.array(z.number().int().positive()).optional(),
          variantParentId: z.number().int().positive().optional(),
          variantSettings: z.any().optional(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/emails/new`, {
          method: "POST",
          body: JSON.stringify(input),
        }));
      }

      case "mautic_update_email": {
        const input = z.object({
          id: z.number().int().positive(),
          name: z.string().optional(),
          subject: z.string().optional(),
          customHtml: z.string().optional(),
          emailType: z.enum(["template", "list"]).optional(),
          isPublished: z.boolean().optional(),
          template: z.string().optional(),
          language: z.string().optional(),
          category: z.number().int().positive().optional(),
          fromName: z.string().optional(),
          fromAddress: z.string().optional(),
          replyToAddress: z.string().optional(),
          bccAddress: z.string().optional(),
          lists: z.array(z.number().int().positive()).optional(),
          variantParentId: z.number().int().positive().optional(),
          variantSettings: z.any().optional(),
        }).parse(args ?? {});
        const { id, ...payload } = input;
        return ok(await mauticRequest(`/api/emails/${id}/edit`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        }));
      }

      case "mautic_delete_email": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/emails/${input.id}/delete`, {
          method: "DELETE",
        }));
      }

      case "mautic_send_email_to_contact": {
        const input = z.object({
          emailId: z.number().int().positive(),
          contactId: z.number().int().positive(),
          tokens: z.record(z.string()).optional(),
          assetAttachments: z.array(z.number().int().positive()).optional(),
        }).parse(args ?? {});
        const body = {};
        if (input.tokens) body.tokens = input.tokens;
        if (input.assetAttachments?.length) body.assetAttachments = input.assetAttachments;
        const hasBody = Object.keys(body).length > 0;
        return ok(await mauticRequest(
          `/api/emails/${input.emailId}/contact/${input.contactId}/send`,
          {
            method: "POST",
            ...(hasBody ? { body: JSON.stringify(body) } : {}),
          }
        ));
      }

      case "mautic_send_email_to_segment": {
        const input = z.object({
          emailId: z.number().int().positive(),
          segmentId: z.number().int().positive(),
        }).parse(args ?? {});
        return ok(await mauticRequest(
          `/api/emails/${input.emailId}/list/${input.segmentId}/send`,
          { method: "POST" }
        ));
      }

      // ── REPORTS ─────────────────────────────────────────────
      case "mautic_get_reports": {
        const input = z.object({
          limit: z.number().int().positive().optional().default(10),
          start: z.number().int().nonnegative().optional().default(0),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/reports${qs(input)}`));
      }

      case "mautic_get_report": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/reports/${input.id}`));
      }

      case "mautic_get_report_data": {
        const input = z.object({
          id: z.number().int().positive(),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          limit: z.number().int().positive().optional().default(30),
          page: z.number().int().positive().optional().default(1),
        }).parse(args ?? {});
        const { id, ...params } = input;
        return ok(await mauticRequest(`/api/reports/${id}${qs(params)}`));
      }

      // ── WEBHOOKS ────────────────────────────────────────────
      case "mautic_list_webhooks": {
        const input = z.object({
          limit: z.number().int().positive().optional().default(10),
          start: z.number().int().nonnegative().optional().default(0),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/hooks${qs(input)}`));
      }

      case "mautic_get_webhook": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/hooks/${input.id}`));
      }

      case "mautic_create_webhook": {
        const input = z.object({
          name: z.string(),
          webhookUrl: z.string().url(),
          description: z.string().optional(),
          isPublished: z.boolean().optional(),
          events: z.array(z.string()).optional(),
          eventsOrderbyDir: z.string().optional(),
          isQueuedOnly: z.boolean().optional(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/hooks/new`, {
          method: "POST",
          body: JSON.stringify(stripUndefined(input)),
        }));
      }

      case "mautic_update_webhook": {
        const input = z.object({
          id: z.number().int().positive(),
          name: z.string().optional(),
          webhookUrl: z.string().url().optional(),
          description: z.string().optional(),
          isPublished: z.boolean().optional(),
          events: z.array(z.string()).optional(),
          eventsOrderbyDir: z.string().optional(),
          isQueuedOnly: z.boolean().optional(),
        }).parse(args ?? {});
        const { id, ...payload } = input;
        return ok(await mauticRequest(`/api/hooks/${id}/edit`, {
          method: "PATCH",
          body: JSON.stringify(stripUndefined(payload)),
        }));
      }

      case "mautic_delete_webhook": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/hooks/${input.id}/delete`, {
          method: "DELETE",
        }));
      }

      // ── CATEGORIES ──────────────────────────────────────────
      case "mautic_list_categories": {
        return ok(await mauticRequest(`/api/categories`));
      }

      case "mautic_get_category": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/categories/${input.id}`));
      }

      case "mautic_create_category": {
        const input = z.object({
          title: z.string(),
          alias: z.string().optional(),
          description: z.string().optional(),
          color: z.string().optional(),
          bundle: z.string().optional(),
          isPublished: z.boolean().optional(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/categories/new`, {
          method: "POST",
          body: JSON.stringify(input),
        }));
      }

      case "mautic_update_category": {
        const input = z.object({
          id: z.number().int().positive(),
          title: z.string().optional(),
          alias: z.string().optional(),
          description: z.string().optional(),
          color: z.string().optional(),
          bundle: z.string().optional(),
          isPublished: z.boolean().optional(),
        }).parse(args ?? {});
        const { id, ...payload } = input;
        return ok(await mauticRequest(`/api/categories/${id}/edit`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        }));
      }

      case "mautic_delete_category": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/categories/${input.id}/delete`, {
          method: "DELETE",
        }));
      }

      // ── COMPANIES ───────────────────────────────────────────
      case "mautic_list_companies": {
        const input = listSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/companies${qs(input)}`));
      }

      case "mautic_get_company": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/companies/${input.id}`));
      }

      case "mautic_create_company": {
        const input = z.object({ fields: z.any() }).parse(args ?? {});
        return ok(await mauticRequest(`/api/companies/new`, {
          method: "POST",
          body: JSON.stringify(input.fields),
        }));
      }

      case "mautic_update_company": {
        const input = z.object({
          id: z.number().int().positive(),
          fields: z.any(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/companies/${input.id}/edit`, {
          method: "PATCH",
          body: JSON.stringify(input.fields),
        }));
      }

      case "mautic_delete_company": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/companies/${input.id}/delete`, {
          method: "DELETE",
        }));
      }

      case "mautic_add_contact_to_company": {
        const input = z.object({
          companyId: z.number().int().positive(),
          contactId: z.number().int().positive(),
        }).parse(args ?? {});
        return ok(await mauticRequest(
          `/api/companies/${input.companyId}/contact/${input.contactId}/add`,
          { method: "POST" }
        ));
      }

      case "mautic_remove_contact_from_company": {
        const input = z.object({
          companyId: z.number().int().positive(),
          contactId: z.number().int().positive(),
        }).parse(args ?? {});
        return ok(await mauticRequest(
          `/api/companies/${input.companyId}/contact/${input.contactId}/remove`,
          { method: "POST" }
        ));
      }

      // ── NOTES ───────────────────────────────────────────────
      case "mautic_list_notes": {
        const input = listSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/notes${qs(input)}`));
      }

      case "mautic_get_note": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/notes/${input.id}`));
      }

      case "mautic_create_note": {
        const input = z.object({
          text: z.string(),
          contact: z.number().int().positive(),
          type: z.string().optional(),
          isPrivate: z.boolean().optional(),
        }).parse(args ?? {});
        const { contact, ...rest } = input;
        return ok(await mauticRequest(`/api/notes/new`, {
          method: "POST",
          body: JSON.stringify({ ...rest, lead: contact }),
        }));
      }

      case "mautic_delete_note": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/notes/${input.id}/delete`, {
          method: "DELETE",
        }));
      }

      case "mautic_update_note": {
        const input = z.object({
          id: z.number().int().positive(),
          text: z.string().optional(),
          contact: z.number().int().positive().optional(),
          type: z.string().optional(),
          isPrivate: z.boolean().optional(),
        }).parse(args ?? {});
        const { id, contact, ...rest } = input;
        const notePayload = { ...rest };
        if (contact !== undefined) notePayload.lead = contact;
        return ok(await mauticRequest(`/api/notes/${id}/edit`, {
          method: "PATCH",
          body: JSON.stringify(notePayload),
        }));
      }

      // ── TAGS ────────────────────────────────────────────────
      case "mautic_list_tags": {
        const input = listSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/tags${qs(input)}`));
      }

      case "mautic_get_tag": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/tags/${input.id}`));
      }

      case "mautic_create_tag": {
        const input = z.object({ tag: z.string() }).parse(args ?? {});
        return ok(await mauticRequest(`/api/tags/new`, {
          method: "POST",
          body: JSON.stringify(input),
        }));
      }

      case "mautic_delete_tag": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/tags/${input.id}/delete`, {
          method: "DELETE",
        }));
      }

      // ── FORMS ───────────────────────────────────────────────
      case "mautic_list_forms": {
        const input = listSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/forms${qs(input)}`));
      }

      case "mautic_get_form": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/forms/${input.id}`));
      }

      case "mautic_create_form": {
        const input = z.object({
          name: z.string(),
          alias: z.string().optional(),
          description: z.string().optional(),
          isPublished: z.boolean().optional(),
          formType: z.string().optional(),
          postAction: z.string().optional(),
          template: z.string().optional(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/forms/new`, {
          method: "POST",
          body: JSON.stringify(input),
        }));
      }

      case "mautic_update_form": {
        // Mautic bug #15330: forms get silently unpublished when edited via PUT/PATCH
        // unless isPublished is explicitly included. Auto-preserve it.
        const input = z.object({
          id: z.number().int().positive(),
          name: z.string().optional(),
          alias: z.string().optional(),
          description: z.string().optional(),
          isPublished: z.boolean().optional(),
          formType: z.string().optional(),
          postAction: z.string().optional(),
          template: z.string().optional(),
        }).parse(args ?? {});
        const { id, ...payload } = input;
        if (payload.isPublished === undefined) {
          const current = await mauticRequest(`/api/forms/${id}`);
          const form = current?.form || current;
          if (form?.isPublished !== undefined) {
            payload.isPublished = !!form.isPublished;
          }
        }
        return ok(await mauticRequest(`/api/forms/${id}/edit`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        }));
      }

      case "mautic_delete_form": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/forms/${input.id}/delete`, {
          method: "DELETE",
        }));
      }

      // ── PAGES ───────────────────────────────────────────────
      case "mautic_list_pages": {
        const input = listSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/pages${qs(input)}`));
      }

      case "mautic_get_page": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/pages/${input.id}`));
      }

      case "mautic_create_page": {
        const input = z.object({
          title: z.string(),
          alias: z.string().optional(),
          content: z.string().optional(),
          isPublished: z.boolean().optional(),
          language: z.string().optional(),
          template: z.string().optional(),
          category: z.number().int().positive().optional(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/pages/new`, {
          method: "POST",
          body: JSON.stringify(input),
        }));
      }

      case "mautic_update_page": {
        const input = z.object({
          id: z.number().int().positive(),
          title: z.string().optional(),
          alias: z.string().optional(),
          content: z.string().optional(),
          isPublished: z.boolean().optional(),
          language: z.string().optional(),
          template: z.string().optional(),
          category: z.number().int().positive().optional(),
        }).parse(args ?? {});
        const { id, ...payload } = input;
        return ok(await mauticRequest(`/api/pages/${id}/edit`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        }));
      }

      case "mautic_delete_page": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/pages/${input.id}/delete`, {
          method: "DELETE",
        }));
      }

      // ── USERS ───────────────────────────────────────────────
      case "mautic_list_users": {
        const input = listSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/users${qs(input)}`));
      }

      case "mautic_get_user": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/users/${input.id}`));
      }

      // ── STATS ───────────────────────────────────────────────
      case "mautic_list_stats": {
        return ok(await mauticRequest(`/api/stats`));
      }

      case "mautic_get_stat": {
        const input = z.object({
          table: z.string(),
          limit: z.number().int().positive().optional().default(100),
          start: z.number().int().nonnegative().optional().default(0),
          where: z.array(z.object({
            col: z.string(),
            expr: z.string(),
            val: z.any().optional(),
          })).optional(),
          order: z.array(z.object({
            col: z.string(),
            dir: z.string().optional().default("ASC"),
          })).optional(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/stats/${input.table}${statsQs({
          start: input.start,
          limit: input.limit,
          where: input.where,
          order: input.order,
        })}`));
      }

      // ── STAGES ───────────────────────────────────────────────
      case "mautic_list_stages": {
        const input = listSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/stages${qs(input)}`));
      }

      case "mautic_get_stage": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/stages/${input.id}`));
      }

      case "mautic_create_stage": {
        const input = z.object({
          name: z.string(),
          description: z.string().optional(),
          weight: z.number().int().optional(),
          isPublished: z.boolean().optional(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/stages/new`, {
          method: "POST",
          body: JSON.stringify(input),
        }));
      }

      case "mautic_update_stage": {
        const input = z.object({
          id: z.number().int().positive(),
          name: z.string().optional(),
          description: z.string().optional(),
          weight: z.number().int().optional(),
          isPublished: z.boolean().optional(),
        }).parse(args ?? {});
        const { id, ...payload } = input;
        return ok(await mauticRequest(`/api/stages/${id}/edit`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        }));
      }

      case "mautic_delete_stage": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/stages/${input.id}/delete`, {
          method: "DELETE",
        }));
      }

      case "mautic_add_contact_to_stage": {
        const input = z.object({
          stageId: z.number().int().positive(),
          contactId: z.number().int().positive(),
        }).parse(args ?? {});
        return ok(await mauticRequest(
          `/api/stages/${input.stageId}/contact/${input.contactId}/add`,
          { method: "POST" }
        ));
      }

      case "mautic_remove_contact_from_stage": {
        const input = z.object({
          stageId: z.number().int().positive(),
          contactId: z.number().int().positive(),
        }).parse(args ?? {});
        return ok(await mauticRequest(
          `/api/stages/${input.stageId}/contact/${input.contactId}/remove`,
          { method: "POST" }
        ));
      }

      // ── POINTS ───────────────────────────────────────────────
      case "mautic_add_contact_points": {
        const input = z.object({
          contactId: z.number().int().positive(),
          points: z.number().int().positive(),
        }).parse(args ?? {});
        return ok(await mauticRequest(
          `/api/contacts/${input.contactId}/points/plus/${input.points}`,
          { method: "POST" }
        ));
      }

      case "mautic_subtract_contact_points": {
        const input = z.object({
          contactId: z.number().int().positive(),
          points: z.number().int().positive(),
        }).parse(args ?? {});
        return ok(await mauticRequest(
          `/api/contacts/${input.contactId}/points/minus/${input.points}`,
          { method: "POST" }
        ));
      }

      case "mautic_list_point_triggers": {
        const input = listSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/points/triggers${qs(input)}`));
      }

      case "mautic_get_point_trigger": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/points/triggers/${input.id}`));
      }

      case "mautic_list_point_actions": {
        const input = listSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/points${qs(input)}`));
      }

      case "mautic_get_point_action": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/points/${input.id}`));
      }

      // ── POINT GROUPS (v5+) ──────────────────────────────────
      case "mautic_list_point_groups": {
        const input = listSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/points/groups${qs(input)}`));
      }

      case "mautic_get_point_group": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/points/groups/${input.id}`));
      }

      case "mautic_create_point_group": {
        const input = z.object({
          name: z.string(),
          description: z.string().optional(),
          isPublished: z.boolean().optional(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/points/groups/new`, {
          method: "POST",
          body: JSON.stringify(input),
        }));
      }

      case "mautic_update_point_group": {
        const input = z.object({
          id: z.number().int().positive(),
          name: z.string().optional(),
          description: z.string().optional(),
          isPublished: z.boolean().optional(),
        }).parse(args ?? {});
        const { id, ...payload } = input;
        return ok(await mauticRequest(`/api/points/groups/${id}/edit`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        }));
      }

      case "mautic_delete_point_group": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/points/groups/${input.id}/delete`, {
          method: "DELETE",
        }));
      }

      // ── ASSETS ───────────────────────────────────────────────
      case "mautic_list_assets": {
        const input = listSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/assets${qs(input)}`));
      }

      case "mautic_get_asset": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/assets/${input.id}`));
      }

      case "mautic_create_asset": {
        const input = z.object({
          title: z.string(),
          storageLocation: z.enum(["local", "remote"]),
          file: z.string(),
          alias: z.string().optional(),
          description: z.string().optional(),
          language: z.string().optional(),
          isPublished: z.boolean().optional(),
          publishUp: z.string().optional(),
          publishDown: z.string().optional(),
          category: z.number().int().positive().optional(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/assets/new`, {
          method: "POST",
          body: JSON.stringify(input),
        }));
      }

      case "mautic_update_asset": {
        const input = z.object({
          id: z.number().int().positive(),
          title: z.string().optional(),
          alias: z.string().optional(),
          description: z.string().optional(),
          language: z.string().optional(),
          isPublished: z.boolean().optional(),
          publishUp: z.string().optional(),
          publishDown: z.string().optional(),
          category: z.number().int().positive().optional(),
        }).parse(args ?? {});
        const { id, ...payload } = input;
        return ok(await mauticRequest(`/api/assets/${id}/edit`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        }));
      }

      case "mautic_delete_asset": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/assets/${input.id}/delete`, {
          method: "DELETE",
        }));
      }

      // ── DYNAMIC CONTENT ──────────────────────────────────────
      case "mautic_list_dynamic_contents": {
        const input = listSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/dynamiccontents${qs(input)}`));
      }

      case "mautic_get_dynamic_content": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/dynamiccontents/${input.id}`));
      }

      case "mautic_create_dynamic_content": {
        const input = z.object({
          name: z.string(),
          content: z.string().optional(),
          isPublished: z.boolean().optional(),
          language: z.string().optional(),
          isCampaignBased: z.boolean().optional(),
          slotName: z.string().optional(),
          category: z.number().int().positive().optional(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/dynamiccontents/new`, {
          method: "POST",
          body: JSON.stringify(input),
        }));
      }

      case "mautic_update_dynamic_content": {
        const input = z.object({
          id: z.number().int().positive(),
          name: z.string().optional(),
          content: z.string().optional(),
          isPublished: z.boolean().optional(),
          language: z.string().optional(),
          isCampaignBased: z.boolean().optional(),
          slotName: z.string().optional(),
          category: z.number().int().positive().optional(),
        }).parse(args ?? {});
        const { id, ...payload } = input;
        return ok(await mauticRequest(`/api/dynamiccontents/${id}/edit`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        }));
      }

      case "mautic_delete_dynamic_content": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/dynamiccontents/${input.id}/delete`, {
          method: "DELETE",
        }));
      }

      // ── FOCUS ITEMS ──────────────────────────────────────────
      case "mautic_list_focus": {
        const input = listSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/focus${qs(input)}`));
      }

      case "mautic_get_focus": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/focus/${input.id}`));
      }

      case "mautic_create_focus": {
        const input = z.object({
          name: z.string(),
          description: z.string().optional(),
          isPublished: z.boolean().optional(),
          type: z.string().optional(),
          style: z.string().optional(),
          properties: z.any().optional(),
          category: z.number().int().positive().optional(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/focus/new`, {
          method: "POST",
          body: JSON.stringify(input),
        }));
      }

      case "mautic_update_focus": {
        const input = z.object({
          id: z.number().int().positive(),
          name: z.string().optional(),
          description: z.string().optional(),
          isPublished: z.boolean().optional(),
          type: z.string().optional(),
          style: z.string().optional(),
          properties: z.any().optional(),
          category: z.number().int().positive().optional(),
        }).parse(args ?? {});
        const { id, ...payload } = input;
        return ok(await mauticRequest(`/api/focus/${id}/edit`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        }));
      }

      case "mautic_delete_focus": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/focus/${input.id}/delete`, {
          method: "DELETE",
        }));
      }

      // ── FORM SUBMISSIONS ─────────────────────────────────────
      case "mautic_get_form_submissions": {
        const input = z.object({
          formId: z.number().int().positive(),
          limit: z.number().int().positive().optional().default(10),
          start: z.number().int().nonnegative().optional().default(0),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/forms/${input.formId}/submissions${qs({
          limit: input.limit,
          start: input.start,
        })}`));
      }

      case "mautic_get_form_submission": {
        const input = z.object({
          formId: z.number().int().positive(),
          submissionId: z.number().int().positive(),
        }).parse(args ?? {});
        return ok(await mauticRequest(
          `/api/forms/${input.formId}/submissions/${input.submissionId}`
        ));
      }

      // ── ROLES ────────────────────────────────────────────────
      case "mautic_list_roles": {
        const input = listSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/roles${qs(input)}`));
      }

      case "mautic_get_role": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/roles/${input.id}`));
      }

      // ── DEVICES ──────────────────────────────────────────────
      case "mautic_get_contact_devices": {
        const input = z.object({
          id: z.number().int().positive(),
          search: z.string().optional(),
          limit: z.number().int().positive().optional().default(10),
          start: z.number().int().nonnegative().optional().default(0),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/contacts/${input.id}/devices${qs({
          search: input.search,
          limit: input.limit,
          start: input.start,
        })}`));
      }

      // ── THEMES ───────────────────────────────────────────────
      case "mautic_list_themes": {
        return ok(await mauticRequest(`/api/themes`));
      }

      case "mautic_get_theme": {
        const input = z.object({ name: z.string() }).parse(args ?? {});
        return ok(await mauticRequest(`/api/themes/${input.name}`));
      }

      // ── CONTACT BATCH ────────────────────────────────────────
      case "mautic_batch_contacts": {
        const input = z.object({
          contacts: z.array(z.any()),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/contacts/batch/new`, {
          method: "POST",
          body: JSON.stringify(input.contacts),
        }));
      }

      case "mautic_batch_delete_contacts": {
        const input = z.object({
          ids: z.array(z.number().int().positive()),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/contacts/batch/delete`, {
          method: "DELETE",
          body: JSON.stringify(input.ids),
        }));
      }

      // Contact import handlers removed — no CSV import API in Mautic v5/v7

      // ── NEW v1.2.0 HANDLERS ────────────────────────────────────

      case "mautic_get_email_stats": {
        const input = z.object({
          emailId: z.number().int().positive().optional(),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          isRead: z.boolean().optional(),
          isFailed: z.boolean().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("date_sent"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        let wi = 0;
        if (input.emailId !== undefined) {
          wheres.push(`where[${wi}][col]=email_id&where[${wi}][expr]=eq&where[${wi}][val]=${input.emailId}`);
          wi++;
        }
        if (input.dateFrom !== undefined) {
          wheres.push(`where[${wi}][col]=date_sent&where[${wi}][expr]=gte&where[${wi}][val]=${encodeURIComponent(input.dateFrom)}`);
          wi++;
        }
        if (input.dateTo !== undefined) {
          wheres.push(`where[${wi}][col]=date_sent&where[${wi}][expr]=lte&where[${wi}][val]=${encodeURIComponent(input.dateTo)}`);
          wi++;
        }
        if (input.isRead !== undefined) {
          wheres.push(`where[${wi}][col]=is_read&where[${wi}][expr]=eq&where[${wi}][val]=${input.isRead ? 1 : 0}`);
          wi++;
        }
        if (input.isFailed !== undefined) {
          wheres.push(`where[${wi}][col]=is_failed&where[${wi}][expr]=eq&where[${wi}][val]=${input.isFailed ? 1 : 0}`);
          wi++;
        }
        const statsQs = [
          `limit=${input.limit}`,
          `start=${input.start}`,
          `order[0][col]=${input.orderBy}`,
          `order[0][dir]=${input.orderByDir}`,
          ...wheres,
        ].join("&");
        return ok(await mauticRequest(`/api/stats/email_stats?${statsQs}`));
      }

      case "mautic_get_campaign_contacts": {
        const input = z.object({
          id: z.number().int().positive(),
          limit: z.number().int().positive().optional().default(25),
          start: z.number().int().nonnegative().optional().default(0),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/campaigns/${input.id}/contacts${qs({
          limit: input.limit,
          start: input.start,
        })}`));
      }

      case "mautic_get_campaign_event_log": {
        const input = z.object({
          campaignId: z.number().int().positive().optional(),
          contactId: z.number().int().positive().optional(),
          eventId: z.number().int().positive().optional(),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
        }).parse(args ?? {});
        const wheres = [];
        let wi = 0;
        if (input.campaignId !== undefined) {
          wheres.push(`where[${wi}][col]=campaign_id&where[${wi}][expr]=eq&where[${wi}][val]=${input.campaignId}`);
          wi++;
        }
        if (input.contactId !== undefined) {
          wheres.push(`where[${wi}][col]=lead_id&where[${wi}][expr]=eq&where[${wi}][val]=${input.contactId}`);
          wi++;
        }
        if (input.eventId !== undefined) {
          wheres.push(`where[${wi}][col]=event_id&where[${wi}][expr]=eq&where[${wi}][val]=${input.eventId}`);
          wi++;
        }
        if (input.dateFrom !== undefined) {
          wheres.push(`where[${wi}][col]=date_triggered&where[${wi}][expr]=gte&where[${wi}][val]=${encodeURIComponent(input.dateFrom)}`);
          wi++;
        }
        if (input.dateTo !== undefined) {
          wheres.push(`where[${wi}][col]=date_triggered&where[${wi}][expr]=lte&where[${wi}][val]=${encodeURIComponent(input.dateTo)}`);
          wi++;
        }
        const logQs = [
          `limit=${input.limit}`,
          `start=${input.start}`,
          ...wheres,
        ].join("&");
        return ok(await mauticRequest(`/api/stats/campaign_lead_event_log?${logQs}`));
      }

      case "mautic_get_audit_log": {
        const input = z.object({
          bundle: z.string().optional(),
          object: z.string().optional(),
          action: z.string().optional(),
          userId: z.number().int().positive().optional(),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
        }).parse(args ?? {});
        const wheres = [];
        let wi = 0;
        if (input.bundle !== undefined) {
          wheres.push(`where[${wi}][col]=bundle&where[${wi}][expr]=eq&where[${wi}][val]=${encodeURIComponent(input.bundle)}`);
          wi++;
        }
        if (input.object !== undefined) {
          wheres.push(`where[${wi}][col]=object&where[${wi}][expr]=eq&where[${wi}][val]=${encodeURIComponent(input.object)}`);
          wi++;
        }
        if (input.action !== undefined) {
          wheres.push(`where[${wi}][col]=action&where[${wi}][expr]=eq&where[${wi}][val]=${encodeURIComponent(input.action)}`);
          wi++;
        }
        if (input.userId !== undefined) {
          wheres.push(`where[${wi}][col]=user_id&where[${wi}][expr]=eq&where[${wi}][val]=${input.userId}`);
          wi++;
        }
        if (input.dateFrom !== undefined) {
          wheres.push(`where[${wi}][col]=date_added&where[${wi}][expr]=gte&where[${wi}][val]=${encodeURIComponent(input.dateFrom)}`);
          wi++;
        }
        if (input.dateTo !== undefined) {
          wheres.push(`where[${wi}][col]=date_added&where[${wi}][expr]=lte&where[${wi}][val]=${encodeURIComponent(input.dateTo)}`);
          wi++;
        }
        const auditQs = [
          `limit=${input.limit}`,
          `start=${input.start}`,
          ...wheres,
        ].join("&");
        return ok(await mauticRequest(`/api/stats/audit_log?${auditQs}`));
      }

      case "mautic_get_webhook_triggers": {
        return ok(await mauticRequest(`/api/hooks/triggers`));
      }

      case "mautic_list_files": {
        const input = z.object({
          dir: z.enum(["images", "media"]),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/files/${input.dir}`));
      }

      case "mautic_create_file": {
        const input = z.object({
          dir: z.enum(["images", "media"]),
          file: z.string(),
          name: z.string(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/files/${input.dir}/new`, {
          method: "POST",
          body: JSON.stringify({ file: input.file, name: input.name }),
        }));
      }

      case "mautic_delete_file": {
        const input = z.object({
          dir: z.enum(["images", "media"]),
          file: z.string(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/files/${input.dir}/${encodeURIComponent(input.file)}/delete`, {
          method: "DELETE",
        }));
      }

      case "mautic_get_dashboard_data": {
        const input = z.object({
          type: z.string().optional(),
        }).parse(args ?? {});
        const path = input.type ? `/api/data/${encodeURIComponent(input.type)}` : `/api/data`;
        return ok(await mauticRequest(path));
      }

      case "mautic_get_self": {
        return ok(await mauticRequest(`/api/users/self`));
      }

      case "mautic_check_user_permissions": {
        const input = z.object({
          id: z.number().int().positive(),
          permissions: z.array(z.string()),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/users/${input.id}/permissioncheck`, {
          method: "POST",
          body: JSON.stringify(input.permissions),
        }));
      }

      case "mautic_delete_form_field": {
        const input = z.object({
          formId: z.number().int().positive(),
          fieldId: z.number().int().positive(),
        }).parse(args ?? {});
        return ok(await mauticRequest(
          `/api/forms/${input.formId}/fields/${input.fieldId}/delete`,
          { method: "DELETE" }
        ));
      }

      case "mautic_delete_form_action": {
        const input = z.object({
          formId: z.number().int().positive(),
          actionId: z.number().int().positive(),
        }).parse(args ?? {});
        return ok(await mauticRequest(
          `/api/forms/${input.formId}/actions/${input.actionId}/delete`,
          { method: "DELETE" }
        ));
      }

      case "mautic_get_form_submissions_by_contact": {
        const input = z.object({
          formId: z.number().int().positive(),
          contactId: z.number().int().positive(),
          limit: z.number().int().positive().optional().default(25),
          start: z.number().int().nonnegative().optional().default(0),
        }).parse(args ?? {});
        return ok(await mauticRequest(
          `/api/forms/${input.formId}/submissions/contact/${input.contactId}${qs({
            limit: input.limit,
            start: input.start,
          })}`
        ));
      }

      case "mautic_record_email_reply": {
        const input = z.object({
          trackingHash: z.string(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/emails/reply/${input.trackingHash}`, {
          method: "POST",
        }));
      }

      case "mautic_merge_contacts": {
        const input = z.object({
          targetId: z.number().int().positive(),
          sourceId: z.number().int().positive(),
        }).parse(args ?? {});
        // Composite merge: GET both → fill empty target fields from source → update target → delete source
        const [target, source] = await Promise.all([
          mauticRequest(`/api/contacts/${input.targetId}`),
          mauticRequest(`/api/contacts/${input.sourceId}`),
        ]);
        const targetFields = target?.contact?.fields?.all || target?.contact?.fields?.core || {};
        const sourceFields = source?.contact?.fields?.all || source?.contact?.fields?.core || {};
        const mergedFields = {};
        for (const [key, val] of Object.entries(sourceFields)) {
          const tv = targetFields[key];
          const sv = typeof val === "object" && val !== null ? val.value ?? val : val;
          const tvv = typeof tv === "object" && tv !== null ? tv.value ?? tv : tv;
          if (sv && !tvv) mergedFields[key] = sv;
        }
        if (Object.keys(mergedFields).length > 0) {
          await mauticRequest(`/api/contacts/${input.targetId}/edit`, {
            method: "PATCH", body: JSON.stringify(mergedFields),
          });
        }
        await mauticRequest(`/api/contacts/${input.sourceId}/delete`, { method: "DELETE" });
        return ok({
          message: `Merged contact ${input.sourceId} into ${input.targetId}`,
          fieldsMerged: Object.keys(mergedFields),
          targetId: input.targetId,
          deletedSourceId: input.sourceId,
        });
      }

      // ── v1.6.1 ─────────────────────────────────────────────────
      case "mautic_generate_tracking_pixel_url": {
        const input = z.object({
          url: z.string().optional(),
          contactEmail: z.string().optional(),
          pageTitle: z.string().optional(),
          referrer: z.string().optional(),
          language: z.string().optional(),
          contactTags: z.string().optional(),
          customParams: z.record(z.any()).optional(),
        }).parse(args ?? {});
        const mauticBase = baseUrl.replace(/\/$/, "");
        const params = new URLSearchParams();
        if (input.url) params.set("url", input.url);
        if (input.contactEmail) params.set("email", input.contactEmail);
        if (input.pageTitle) params.set("page_title", input.pageTitle);
        if (input.referrer) params.set("referrer", input.referrer);
        if (input.language) params.set("language", input.language);
        if (input.contactTags) params.set("tags", input.contactTags);
        if (input.customParams) {
          for (const [k, v] of Object.entries(input.customParams)) params.set(k, String(v));
        }
        const encoded = Buffer.from(params.toString()).toString("base64");
        const pixelUrl = `${mauticBase}/mtracking.gif?d=${encoded}`;
        return ok({
          pixelUrl,
          rawParams: Object.fromEntries(params),
          htmlTag: `<img src="${pixelUrl}" width="1" height="1" alt="" style="display:none" />`,
          description: "Embed this URL/tag to register a page hit in Mautic. The mtracking.gif endpoint is public (no auth required). Tags prefixed with '-' will be removed from the contact.",
        });
      }

      // ── SMS ────────────────────────────────────────────────────
      case "mautic_list_sms": {
        const input = z.object({
          search: z.string().optional(),
          limit: z.number().int().positive().optional().default(10),
          start: z.number().int().nonnegative().optional().default(0),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/smses${qs(stripUndefined({
          search: input.search,
          limit: input.limit,
          start: input.start,
        }))}`));
      }

      case "mautic_get_sms": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/smses/${input.id}`));
      }

      case "mautic_create_sms": {
        const input = z.object({
          name: z.string(),
          message: z.string(),
          isPublished: z.boolean().optional(),
          smsType: z.enum(["template", "list"]).optional(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/smses/new`, {
          method: "POST",
          body: JSON.stringify(input),
        }));
      }

      case "mautic_send_sms_to_contact": {
        const input = z.object({
          smsId: z.number().int().positive(),
          contactId: z.number().int().positive(),
        }).parse(args ?? {});
        return ok(await mauticRequest(
          `/api/smses/${input.smsId}/contact/${input.contactId}/send`,
          { method: "POST" }
        ));
      }

      // ── NOTIFICATIONS ──────────────────────────────────────────
      case "mautic_list_notifications": {
        const input = z.object({
          search: z.string().optional(),
          limit: z.number().int().positive().optional().default(10),
          start: z.number().int().nonnegative().optional().default(0),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/notifications${qs(stripUndefined({
          search: input.search,
          limit: input.limit,
          start: input.start,
        }))}`));
      }

      case "mautic_get_notification": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/notifications/${input.id}`));
      }

      // ── MARKETING MESSAGES ─────────────────────────────────────
      case "mautic_list_messages": {
        const input = z.object({
          search: z.string().optional(),
          limit: z.number().int().positive().optional().default(10),
          start: z.number().int().nonnegative().optional().default(0),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/messages${qs(stripUndefined({
          search: input.search,
          limit: input.limit,
          start: input.start,
        }))}`));
      }

      case "mautic_get_message": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/messages/${input.id}`));
      }

      // ── POINT ACTION TYPES ─────────────────────────────────────
      case "mautic_get_point_action_types": {
        return ok(await mauticRequest(`/api/points/actions/types`));
      }

      // ── v1.3.0 NEW HANDLERS ─────────────────────────────────────

      case "mautic_add_contact_utm": {
        const input = z.object({
          id: z.number().int().positive(),
          utm_campaign: z.string().optional(),
          utm_source: z.string().optional(),
          utm_medium: z.string().optional(),
          utm_content: z.string().optional(),
          utm_term: z.string().optional(),
        }).parse(args ?? {});
        const { id, ...utmData } = input;
        return ok(await mauticRequest(`/api/contacts/${id}/utm/add`, {
          method: "POST",
          body: JSON.stringify(utmData),
        }));
      }

      case "mautic_batch_edit_contacts": {
        const input = z.object({
          contacts: z.array(z.any()),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/contacts/batch/edit`, {
          method: "PATCH",
          body: JSON.stringify(input.contacts),
        }));
      }

      case "mautic_update_sms": {
        const input = z.object({
          id: z.number().int().positive(),
          name: z.string().optional(),
          message: z.string().optional(),
          isPublished: z.boolean().optional(),
          language: z.string().optional(),
          publishUp: z.string().optional(),
          publishDown: z.string().optional(),
        }).parse(args ?? {});
        const { id, ...payload } = input;
        return ok(await mauticRequest(`/api/smses/${id}/edit`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        }));
      }

      case "mautic_delete_sms": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/smses/${input.id}/delete`, {
          method: "DELETE",
        }));
      }

      case "mautic_create_notification": {
        const input = z.object({
          name: z.string(),
          heading: z.string().optional(),
          message: z.string(),
          url: z.string().optional(),
          isPublished: z.boolean().optional(),
          language: z.string().optional(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/notifications/new`, {
          method: "POST",
          body: JSON.stringify(input),
        }));
      }

      case "mautic_update_notification": {
        const input = z.object({
          id: z.number().int().positive(),
          name: z.string().optional(),
          heading: z.string().optional(),
          message: z.string().optional(),
          url: z.string().optional(),
          isPublished: z.boolean().optional(),
          language: z.string().optional(),
        }).parse(args ?? {});
        const { id, ...payload } = input;
        return ok(await mauticRequest(`/api/notifications/${id}/edit`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        }));
      }

      case "mautic_delete_notification": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/notifications/${input.id}/delete`, {
          method: "DELETE",
        }));
      }

      case "mautic_create_message": {
        const input = z.object({
          name: z.string(),
          description: z.string().optional(),
          isPublished: z.boolean().optional(),
          channels: z.any().optional(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/messages/new`, {
          method: "POST",
          body: JSON.stringify(input),
        }));
      }

      case "mautic_update_message": {
        const input = z.object({
          id: z.number().int().positive(),
          name: z.string().optional(),
          description: z.string().optional(),
          isPublished: z.boolean().optional(),
          channels: z.any().optional(),
        }).parse(args ?? {});
        const { id, ...payload } = input;
        return ok(await mauticRequest(`/api/messages/${id}/edit`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        }));
      }

      case "mautic_delete_message": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/messages/${input.id}/delete`, {
          method: "DELETE",
        }));
      }

      case "mautic_create_role": {
        const input = z.object({
          name: z.string(),
          description: z.string().optional(),
          isAdmin: z.boolean().optional(),
          rawPermissions: z.any().optional(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/roles/new`, {
          method: "POST",
          body: JSON.stringify(input),
        }));
      }

      case "mautic_update_role": {
        const input = z.object({
          id: z.number().int().positive(),
          name: z.string().optional(),
          description: z.string().optional(),
          isAdmin: z.boolean().optional(),
          rawPermissions: z.any().optional(),
        }).parse(args ?? {});
        const { id, ...payload } = input;
        return ok(await mauticRequest(`/api/roles/${id}/edit`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        }));
      }

      case "mautic_delete_role": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/roles/${input.id}/delete`, {
          method: "DELETE",
        }));
      }

      case "mautic_create_point_trigger": {
        const input = z.object({
          name: z.string(),
          description: z.string().optional(),
          points: z.number().int(),
          color: z.string().optional(),
          events: z.array(z.any()).optional(),
          isPublished: z.boolean().optional(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/points/triggers/new`, {
          method: "POST",
          body: JSON.stringify(input),
        }));
      }

      case "mautic_update_point_trigger": {
        const input = z.object({
          id: z.number().int().positive(),
          name: z.string().optional(),
          description: z.string().optional(),
          points: z.number().int().optional(),
          color: z.string().optional(),
          events: z.array(z.any()).optional(),
          isPublished: z.boolean().optional(),
        }).parse(args ?? {});
        const { id, ...payload } = input;
        return ok(await mauticRequest(`/api/points/triggers/${id}/edit`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        }));
      }

      case "mautic_delete_point_trigger": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/points/triggers/${input.id}/delete`, {
          method: "DELETE",
        }));
      }

      case "mautic_create_point_action": {
        const input = z.object({
          name: z.string(),
          description: z.string().optional(),
          type: z.string(),
          delta: z.number().int(),
          properties: z.any().optional(),
          isPublished: z.boolean().optional(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/points/new`, {
          method: "POST",
          body: JSON.stringify(input),
        }));
      }

      case "mautic_update_point_action": {
        const input = z.object({
          id: z.number().int().positive(),
          name: z.string().optional(),
          description: z.string().optional(),
          type: z.string().optional(),
          delta: z.number().int().optional(),
          properties: z.any().optional(),
          isPublished: z.boolean().optional(),
        }).parse(args ?? {});
        const { id, ...payload } = input;
        return ok(await mauticRequest(`/api/points/${id}/edit`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        }));
      }

      case "mautic_delete_point_action": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/points/${input.id}/delete`, {
          method: "DELETE",
        }));
      }

      // ── v1.4.0 NEW HANDLERS ─────────────────────────────────────

      case "mautic_get_page_hit_stats": {
        const input = z.object({
          pageId: z.number().int().positive().optional(),
          leadId: z.number().int().positive().optional(),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          url: z.string().optional(),
          country: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("date_hit"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        let wi = 0;
        if (input.pageId !== undefined) { wheres.push({ col: "page_id", expr: "eq", val: input.pageId }); }
        if (input.leadId !== undefined) { wheres.push({ col: "lead_id", expr: "eq", val: input.leadId }); }
        if (input.dateFrom) { wheres.push({ col: "date_hit", expr: "gte", val: input.dateFrom }); }
        if (input.dateTo) { wheres.push({ col: "date_hit", expr: "lte", val: input.dateTo }); }
        if (input.url) { wheres.push({ col: "url", expr: "like", val: `%${input.url}%` }); }
        if (input.country) { wheres.push({ col: "country", expr: "eq", val: input.country }); }
        return ok(await mauticRequest(`/api/stats/page_hits${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_form_submission_stats": {
        const input = z.object({
          formId: z.number().int().positive().optional(),
          leadId: z.number().int().positive().optional(),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("date_submitted"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.formId !== undefined) { wheres.push({ col: "form_id", expr: "eq", val: input.formId }); }
        if (input.leadId !== undefined) { wheres.push({ col: "lead_id", expr: "eq", val: input.leadId }); }
        if (input.dateFrom) { wheres.push({ col: "date_submitted", expr: "gte", val: input.dateFrom }); }
        if (input.dateTo) { wheres.push({ col: "date_submitted", expr: "lte", val: input.dateTo }); }
        return ok(await mauticRequest(`/api/stats/form_submissions${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_sms_stats": {
        const input = z.object({
          smsId: z.number().int().positive().optional(),
          leadId: z.number().int().positive().optional(),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("date_sent"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.smsId !== undefined) { wheres.push({ col: "sms_id", expr: "eq", val: input.smsId }); }
        if (input.leadId !== undefined) { wheres.push({ col: "lead_id", expr: "eq", val: input.leadId }); }
        if (input.dateFrom) { wheres.push({ col: "date_sent", expr: "gte", val: input.dateFrom }); }
        if (input.dateTo) { wheres.push({ col: "date_sent", expr: "lte", val: input.dateTo }); }
        return ok(await mauticRequest(`/api/stats/sms_message_stats${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_asset_download_stats": {
        const input = z.object({
          assetId: z.number().int().positive().optional(),
          leadId: z.number().int().positive().optional(),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("date_download"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.assetId !== undefined) { wheres.push({ col: "asset_id", expr: "eq", val: input.assetId }); }
        if (input.leadId !== undefined) { wheres.push({ col: "lead_id", expr: "eq", val: input.leadId }); }
        if (input.dateFrom) { wheres.push({ col: "date_download", expr: "gte", val: input.dateFrom }); }
        if (input.dateTo) { wheres.push({ col: "date_download", expr: "lte", val: input.dateTo }); }
        return ok(await mauticRequest(`/api/stats/asset_downloads${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_point_change_log": {
        const input = z.object({
          leadId: z.number().int().positive().optional(),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("date_added"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.leadId !== undefined) { wheres.push({ col: "lead_id", expr: "eq", val: input.leadId }); }
        if (input.dateFrom) { wheres.push({ col: "date_added", expr: "gte", val: input.dateFrom }); }
        if (input.dateTo) { wheres.push({ col: "date_added", expr: "lte", val: input.dateTo }); }
        return ok(await mauticRequest(`/api/stats/lead_points_change_log${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_dnc_list": {
        const input = z.object({
          leadId: z.number().int().positive().optional(),
          channel: z.string().optional(),
          reason: z.number().int().optional(),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("date_added"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.leadId !== undefined) { wheres.push({ col: "lead_id", expr: "eq", val: input.leadId }); }
        if (input.channel) { wheres.push({ col: "channel", expr: "eq", val: input.channel }); }
        if (input.reason !== undefined) { wheres.push({ col: "reason", expr: "eq", val: input.reason }); }
        if (input.dateFrom) { wheres.push({ col: "date_added", expr: "gte", val: input.dateFrom }); }
        if (input.dateTo) { wheres.push({ col: "date_added", expr: "lte", val: input.dateTo }); }
        return ok(await mauticRequest(`/api/stats/lead_donotcontact${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_email_ab_results": {
        const input = idSchema.parse(args ?? {});
        const emailData = await mauticRequest(`/api/emails/${input.id}`);
        const email = emailData?.email || emailData;
        const results = {
          id: email.id,
          name: email.name,
          subject: email.subject,
          sentCount: email.sentCount,
          readCount: email.readCount,
          readRate: email.sentCount > 0 ? ((email.readCount / email.sentCount) * 100).toFixed(2) + "%" : "0%",
          variantSentCount: email.variantSentCount,
          variantReadCount: email.variantReadCount,
          isVariant: !!email.variantParent,
          variantParentId: email.variantParent?.id || null,
          variantStartDate: email.variantStartDate,
          variantSettings: email.variantSettings,
          variants: {},
        };
        // If this email has variants (children), fetch them
        if (email.variantChildren && Object.keys(email.variantChildren).length > 0) {
          for (const [vid, variant] of Object.entries(email.variantChildren)) {
            results.variants[vid] = {
              id: variant.id,
              name: variant.name,
              subject: variant.subject,
              sentCount: variant.sentCount,
              readCount: variant.readCount,
              readRate: variant.sentCount > 0 ? ((variant.readCount / variant.sentCount) * 100).toFixed(2) + "%" : "0%",
              variantSentCount: variant.variantSentCount,
              variantReadCount: variant.variantReadCount,
            };
          }
        }
        return ok(results);
      }

      case "mautic_list_projects": {
        const input = z.object({
          page: z.number().int().positive().optional().default(1),
          itemsPerPage: z.number().int().positive().optional().default(30),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/v2/projects?page=${input.page}&itemsPerPage=${input.itemsPerPage}`));
      }

      case "mautic_get_project": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/v2/projects/${input.id}`));
      }

      // ── v1.5.0 NEW HANDLERS ─────────────────────────────────────

      case "mautic_import_contacts_csv": {
        const input = z.object({
          csv: z.string(),
          delimiter: z.string().optional().default(","),
          batchSize: z.number().int().positive().optional().default(100),
        }).parse(args ?? {});
        // Parse CSV
        const lines = input.csv.split(/\r?\n/).filter(l => l.trim());
        if (lines.length < 2) throw new Error("CSV must have a header row and at least one data row");
        const headers = lines[0].split(input.delimiter).map(h => h.trim().replace(/^["']|["']$/g, ""));
        const contacts = [];
        for (let i = 1; i < lines.length; i++) {
          const values = lines[i].split(input.delimiter).map(v => v.trim().replace(/^["']|["']$/g, ""));
          const contact = {};
          headers.forEach((h, idx) => { if (values[idx] !== undefined && values[idx] !== "") contact[h] = values[idx]; });
          if (Object.keys(contact).length > 0) contacts.push(contact);
        }
        if (contacts.length === 0) throw new Error("No valid contact rows found in CSV");
        // Batch create
        const results = [];
        for (let i = 0; i < contacts.length; i += input.batchSize) {
          const chunk = contacts.slice(i, i + input.batchSize);
          const r = await mauticRequest(`/api/contacts/batch/new`, {
            method: "POST",
            body: JSON.stringify(chunk),
          });
          results.push({ batch: Math.floor(i / input.batchSize) + 1, count: chunk.length, response: r });
        }
        return ok({
          message: `Imported ${contacts.length} contacts in ${results.length} batch(es)`,
          totalContacts: contacts.length,
          batches: results,
        });
      }

      case "mautic_diagnose_permissions": {
        const selfData = await mauticRequest(`/api/users/self`);
        const user = selfData?.user || selfData;
        const result = {
          userId: user.id,
          username: user.username,
          firstName: user.firstName,
          lastName: user.lastName,
          email: user.email,
          isAdmin: !!user.role?.isAdmin,
          roleName: user.role?.name || "Unknown",
          roleId: user.role?.id || null,
          permissions: user.role?.rawPermissions || user.role?.permissions || "Full system access (isAdmin=true)",
        };
        // If we have a role ID and it's not admin, try to get detailed permissions
        if (result.roleId && !result.isAdmin) {
          try {
            const roleData = await mauticRequest(`/api/roles/${result.roleId}`);
            const role = roleData?.role || roleData;
            result.permissions = role.rawPermissions || role.permissions || {};
          } catch { /* ignore permission fetch errors */ }
        }
        return ok(result);
      }

      case "mautic_update_tag": {
        const input = z.object({
          id: z.number().int().positive(),
          tag: z.string(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/tags/${input.id}/edit`, {
          method: "PATCH",
          body: JSON.stringify({ tag: input.tag }),
        }));
      }

      case "mautic_create_user": {
        const input = z.object({
          firstName: z.string(),
          lastName: z.string(),
          email: z.string(),
          username: z.string(),
          plainPassword: z.object({ password: z.string(), confirm: z.string() }),
          role: z.number().int().positive().optional(),
          isPublished: z.boolean().optional(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/users/new`, {
          method: "POST",
          body: JSON.stringify(input),
        }));
      }

      case "mautic_update_user": {
        const input = z.object({
          id: z.number().int().positive(),
          firstName: z.string().optional(),
          lastName: z.string().optional(),
          email: z.string().optional(),
          username: z.string().optional(),
          role: z.number().int().positive().optional(),
          isPublished: z.boolean().optional(),
        }).parse(args ?? {});
        const { id, ...payload } = input;
        return ok(await mauticRequest(`/api/users/${id}/edit`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        }));
      }

      case "mautic_delete_user": {
        const input = idSchema.parse(args ?? {});
        return ok(await mauticRequest(`/api/users/${input.id}/delete`, {
          method: "DELETE",
        }));
      }

      case "mautic_get_dashboard_data_by_type": {
        const input = z.object({
          type: z.string(),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          timeUnit: z.enum(["Y", "m", "W", "d", "H"]).optional(),
        }).parse(args ?? {});
        const params = new URLSearchParams();
        if (input.dateFrom) params.set("dateFrom", input.dateFrom);
        if (input.dateTo) params.set("dateTo", input.dateTo);
        if (input.timeUnit) params.set("timeUnit", input.timeUnit);
        const q = params.toString();
        return ok(await mauticRequest(`/api/data/${input.type}${q ? `?${q}` : ""}`));
      }

      case "mautic_get_stage_change_log": {
        const input = z.object({
          leadId: z.number().int().positive().optional(),
          stageId: z.number().int().positive().optional(),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("date_added"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.leadId !== undefined) wheres.push({ col: "lead_id", expr: "eq", val: input.leadId });
        if (input.stageId !== undefined) wheres.push({ col: "stage_id", expr: "eq", val: input.stageId });
        if (input.dateFrom) wheres.push({ col: "date_added", expr: "gte", val: input.dateFrom });
        if (input.dateTo) wheres.push({ col: "date_added", expr: "lte", val: input.dateTo });
        return ok(await mauticRequest(`/api/stats/lead_stages_change_log${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_email_click_stats": {
        const input = z.object({
          channelId: z.number().int().positive().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("unique_hits"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.channelId !== undefined) wheres.push({ col: "channel_id", expr: "eq", val: input.channelId });
        return ok(await mauticRequest(`/api/stats/channel_url_trackables${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_campaign_membership": {
        const input = z.object({
          campaignId: z.number().int().positive().optional(),
          leadId: z.number().int().positive().optional(),
          manuallyRemoved: z.boolean().optional(),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("date_added"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.campaignId !== undefined) wheres.push({ col: "campaign_id", expr: "eq", val: input.campaignId });
        if (input.leadId !== undefined) wheres.push({ col: "lead_id", expr: "eq", val: input.leadId });
        if (input.manuallyRemoved !== undefined) wheres.push({ col: "manually_removed", expr: "eq", val: input.manuallyRemoved ? 1 : 0 });
        if (input.dateFrom) wheres.push({ col: "date_added", expr: "gte", val: input.dateFrom });
        if (input.dateTo) wheres.push({ col: "date_added", expr: "lte", val: input.dateTo });
        return ok(await mauticRequest(`/api/stats/campaign_leads${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_segment_membership": {
        const input = z.object({
          segmentId: z.number().int().positive().optional(),
          leadId: z.number().int().positive().optional(),
          manuallyRemoved: z.boolean().optional(),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("date_added"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.segmentId !== undefined) wheres.push({ col: "leadlist_id", expr: "eq", val: input.segmentId });
        if (input.leadId !== undefined) wheres.push({ col: "lead_id", expr: "eq", val: input.leadId });
        if (input.manuallyRemoved !== undefined) wheres.push({ col: "manually_removed", expr: "eq", val: input.manuallyRemoved ? 1 : 0 });
        if (input.dateFrom) wheres.push({ col: "date_added", expr: "gte", val: input.dateFrom });
        if (input.dateTo) wheres.push({ col: "date_added", expr: "lte", val: input.dateTo });
        return ok(await mauticRequest(`/api/stats/lead_lists_leads${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_webhook_log": {
        const input = z.object({
          webhookId: z.number().int().positive().optional(),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("date_added"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.webhookId !== undefined) wheres.push({ col: "webhook_id", expr: "eq", val: input.webhookId });
        if (input.dateFrom) wheres.push({ col: "date_added", expr: "gte", val: input.dateFrom });
        if (input.dateTo) wheres.push({ col: "date_added", expr: "lte", val: input.dateTo });
        return ok(await mauticRequest(`/api/stats/webhook_logs${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_contact_event_log": {
        const input = z.object({
          leadId: z.number().int().positive().optional(),
          bundle: z.string().optional(),
          object: z.string().optional(),
          action: z.string().optional(),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("date_added"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.leadId !== undefined) wheres.push({ col: "lead_id", expr: "eq", val: input.leadId });
        if (input.bundle) wheres.push({ col: "bundle", expr: "eq", val: input.bundle });
        if (input.object) wheres.push({ col: "object", expr: "eq", val: input.object });
        if (input.action) wheres.push({ col: "action", expr: "eq", val: input.action });
        if (input.dateFrom) wheres.push({ col: "date_added", expr: "gte", val: input.dateFrom });
        if (input.dateTo) wheres.push({ col: "date_added", expr: "lte", val: input.dateTo });
        return ok(await mauticRequest(`/api/stats/lead_event_log${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      // ── v1.6.0 STATS WRAPPERS ─────────────────────────────────
      case "mautic_get_email_stats_devices": {
        const input = z.object({
          emailStatId: z.number().int().positive().optional(),
          device: z.string().optional(),
          deviceOsName: z.string().optional(),
          deviceBrand: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("id"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.emailStatId !== undefined) wheres.push({ col: "stat_id", expr: "eq", val: input.emailStatId });
        if (input.device) wheres.push({ col: "device", expr: "eq", val: input.device });
        if (input.deviceOsName) wheres.push({ col: "device_os_name", expr: "eq", val: input.deviceOsName });
        if (input.deviceBrand) wheres.push({ col: "device_brand", expr: "eq", val: input.deviceBrand });
        return ok(await mauticRequest(`/api/stats/email_stats_devices${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_email_stat_replies": {
        const input = z.object({
          statId: z.number().int().positive().optional(),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("date_replied"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.statId !== undefined) wheres.push({ col: "stat_id", expr: "eq", val: input.statId });
        if (input.dateFrom) wheres.push({ col: "date_replied", expr: "gte", val: input.dateFrom });
        if (input.dateTo) wheres.push({ col: "date_replied", expr: "lte", val: input.dateTo });
        return ok(await mauticRequest(`/api/stats/email_stat_replies${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_contact_utmtags_stats": {
        const input = z.object({
          leadId: z.number().int().positive().optional(),
          utmCampaign: z.string().optional(),
          utmSource: z.string().optional(),
          utmMedium: z.string().optional(),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("date_added"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.leadId !== undefined) wheres.push({ col: "lead_id", expr: "eq", val: input.leadId });
        if (input.utmCampaign) wheres.push({ col: "utm_campaign", expr: "eq", val: input.utmCampaign });
        if (input.utmSource) wheres.push({ col: "utm_source", expr: "eq", val: input.utmSource });
        if (input.utmMedium) wheres.push({ col: "utm_medium", expr: "eq", val: input.utmMedium });
        if (input.dateFrom) wheres.push({ col: "date_added", expr: "gte", val: input.dateFrom });
        if (input.dateTo) wheres.push({ col: "date_added", expr: "lte", val: input.dateTo });
        return ok(await mauticRequest(`/api/stats/lead_utmtags${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_contact_devices_stats": {
        const input = z.object({
          leadId: z.number().int().positive().optional(),
          device: z.string().optional(),
          deviceOsName: z.string().optional(),
          deviceBrand: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("date_added"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.leadId !== undefined) wheres.push({ col: "lead_id", expr: "eq", val: input.leadId });
        if (input.device) wheres.push({ col: "device", expr: "eq", val: input.device });
        if (input.deviceOsName) wheres.push({ col: "device_os_name", expr: "eq", val: input.deviceOsName });
        if (input.deviceBrand) wheres.push({ col: "device_brand", expr: "eq", val: input.deviceBrand });
        return ok(await mauticRequest(`/api/stats/lead_devices${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_contact_frequency_rules": {
        const input = z.object({
          leadId: z.number().int().positive().optional(),
          channel: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("id"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.leadId !== undefined) wheres.push({ col: "lead_id", expr: "eq", val: input.leadId });
        if (input.channel) wheres.push({ col: "channel", expr: "eq", val: input.channel });
        return ok(await mauticRequest(`/api/stats/lead_frequencyrules${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_contact_categories": {
        const input = z.object({
          leadId: z.number().int().positive().optional(),
          categoryId: z.number().int().positive().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("id"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.leadId !== undefined) wheres.push({ col: "lead_id", expr: "eq", val: input.leadId });
        if (input.categoryId !== undefined) wheres.push({ col: "category_id", expr: "eq", val: input.categoryId });
        return ok(await mauticRequest(`/api/stats/lead_categories${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_contact_companies_change_log": {
        const input = z.object({
          leadId: z.number().int().positive().optional(),
          companyId: z.number().int().positive().optional(),
          type: z.string().optional(),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("date_added"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.leadId !== undefined) wheres.push({ col: "lead_id", expr: "eq", val: input.leadId });
        if (input.companyId !== undefined) wheres.push({ col: "company_id", expr: "eq", val: input.companyId });
        if (input.type) wheres.push({ col: "type", expr: "eq", val: input.type });
        if (input.dateFrom) wheres.push({ col: "date_added", expr: "gte", val: input.dateFrom });
        if (input.dateTo) wheres.push({ col: "date_added", expr: "lte", val: input.dateTo });
        return ok(await mauticRequest(`/api/stats/lead_companies_change_log${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_companies_contacts_stats": {
        const input = z.object({
          companyId: z.number().int().positive().optional(),
          leadId: z.number().int().positive().optional(),
          isPrimary: z.number().int().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("id"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.companyId !== undefined) wheres.push({ col: "company_id", expr: "eq", val: input.companyId });
        if (input.leadId !== undefined) wheres.push({ col: "lead_id", expr: "eq", val: input.leadId });
        if (input.isPrimary !== undefined) wheres.push({ col: "is_primary", expr: "eq", val: input.isPrimary });
        return ok(await mauticRequest(`/api/stats/companies_leads${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_channel_url_trackables": {
        const input = z.object({
          channelId: z.number().int().positive().optional(),
          channel: z.string().optional(),
          redirectId: z.number().int().positive().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("id"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.channelId !== undefined) wheres.push({ col: "channel_id", expr: "eq", val: input.channelId });
        if (input.channel) wheres.push({ col: "channel", expr: "eq", val: input.channel });
        if (input.redirectId !== undefined) wheres.push({ col: "redirect_id", expr: "eq", val: input.redirectId });
        return ok(await mauticRequest(`/api/stats/channel_url_trackables${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_video_hits": {
        const input = z.object({
          leadId: z.number().int().positive().optional(),
          url: z.string().optional(),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("date_hit"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.leadId !== undefined) wheres.push({ col: "lead_id", expr: "eq", val: input.leadId });
        if (input.url) wheres.push({ col: "url", expr: "like", val: `%${input.url}%` });
        if (input.dateFrom) wheres.push({ col: "date_hit", expr: "gte", val: input.dateFrom });
        if (input.dateTo) wheres.push({ col: "date_hit", expr: "lte", val: input.dateTo });
        return ok(await mauticRequest(`/api/stats/video_hits${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_page_redirects": {
        const input = z.object({
          redirectId: z.number().int().positive().optional(),
          url: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("id"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.redirectId !== undefined) wheres.push({ col: "id", expr: "eq", val: input.redirectId });
        if (input.url) wheres.push({ col: "url", expr: "like", val: `%${input.url}%` });
        return ok(await mauticRequest(`/api/stats/page_redirects${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_ip_addresses": {
        const input = z.object({
          ipAddress: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("id"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.ipAddress) wheres.push({ col: "ip_address", expr: "like", val: `%${input.ipAddress}%` });
        return ok(await mauticRequest(`/api/stats/ip_addresses${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_dynamic_content_lead_data": {
        const input = z.object({
          leadId: z.number().int().positive().optional(),
          dynamicContentId: z.number().int().positive().optional(),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("date_added"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.leadId !== undefined) wheres.push({ col: "lead_id", expr: "eq", val: input.leadId });
        if (input.dynamicContentId !== undefined) wheres.push({ col: "dynamic_content_id", expr: "eq", val: input.dynamicContentId });
        if (input.dateFrom) wheres.push({ col: "date_added", expr: "gte", val: input.dateFrom });
        if (input.dateTo) wheres.push({ col: "date_added", expr: "lte", val: input.dateTo });
        return ok(await mauticRequest(`/api/stats/dynamic_content_lead_data${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_dynamic_content_stats": {
        const input = z.object({
          dynamicContentId: z.number().int().positive().optional(),
          leadId: z.number().int().positive().optional(),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("date_sent"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.dynamicContentId !== undefined) wheres.push({ col: "dynamic_content_id", expr: "eq", val: input.dynamicContentId });
        if (input.leadId !== undefined) wheres.push({ col: "lead_id", expr: "eq", val: input.leadId });
        if (input.dateFrom) wheres.push({ col: "date_sent", expr: "gte", val: input.dateFrom });
        if (input.dateTo) wheres.push({ col: "date_sent", expr: "lte", val: input.dateTo });
        return ok(await mauticRequest(`/api/stats/dynamic_content_stats${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_focus_stats": {
        const input = z.object({
          focusId: z.number().int().positive().optional(),
          leadId: z.number().int().positive().optional(),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("id"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.focusId !== undefined) wheres.push({ col: "focus_id", expr: "eq", val: input.focusId });
        if (input.leadId !== undefined) wheres.push({ col: "lead_id", expr: "eq", val: input.leadId });
        if (input.dateFrom) wheres.push({ col: "date_added", expr: "gte", val: input.dateFrom });
        if (input.dateTo) wheres.push({ col: "date_added", expr: "lte", val: input.dateTo });
        return ok(await mauticRequest(`/api/stats/focus_stats${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_point_lead_action_log": {
        const input = z.object({
          leadId: z.number().int().positive().optional(),
          pointId: z.number().int().positive().optional(),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("date_fired"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.leadId !== undefined) wheres.push({ col: "lead_id", expr: "eq", val: input.leadId });
        if (input.pointId !== undefined) wheres.push({ col: "point_id", expr: "eq", val: input.pointId });
        if (input.dateFrom) wheres.push({ col: "date_fired", expr: "gte", val: input.dateFrom });
        if (input.dateTo) wheres.push({ col: "date_fired", expr: "lte", val: input.dateTo });
        return ok(await mauticRequest(`/api/stats/point_lead_action_log${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_point_lead_event_log": {
        const input = z.object({
          leadId: z.number().int().positive().optional(),
          eventId: z.number().int().positive().optional(),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("date_fired"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.leadId !== undefined) wheres.push({ col: "lead_id", expr: "eq", val: input.leadId });
        if (input.eventId !== undefined) wheres.push({ col: "event_id", expr: "eq", val: input.eventId });
        if (input.dateFrom) wheres.push({ col: "date_fired", expr: "gte", val: input.dateFrom });
        if (input.dateTo) wheres.push({ col: "date_fired", expr: "lte", val: input.dateTo });
        return ok(await mauticRequest(`/api/stats/point_lead_event_log${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_stage_lead_action_log": {
        const input = z.object({
          leadId: z.number().int().positive().optional(),
          stageId: z.number().int().positive().optional(),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("date_fired"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.leadId !== undefined) wheres.push({ col: "lead_id", expr: "eq", val: input.leadId });
        if (input.stageId !== undefined) wheres.push({ col: "stage_id", expr: "eq", val: input.stageId });
        if (input.dateFrom) wheres.push({ col: "date_fired", expr: "gte", val: input.dateFrom });
        if (input.dateTo) wheres.push({ col: "date_fired", expr: "lte", val: input.dateTo });
        return ok(await mauticRequest(`/api/stats/stage_lead_action_log${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      case "mautic_get_push_notification_stats": {
        const input = z.object({
          notificationId: z.number().int().positive().optional(),
          leadId: z.number().int().positive().optional(),
          dateFrom: z.string().optional(),
          dateTo: z.string().optional(),
          limit: z.number().int().positive().optional().default(50),
          start: z.number().int().nonnegative().optional().default(0),
          orderBy: z.string().optional().default("date_sent"),
          orderByDir: z.enum(["asc", "desc"]).optional().default("desc"),
        }).parse(args ?? {});
        const wheres = [];
        if (input.notificationId !== undefined) wheres.push({ col: "notification_id", expr: "eq", val: input.notificationId });
        if (input.leadId !== undefined) wheres.push({ col: "lead_id", expr: "eq", val: input.leadId });
        if (input.dateFrom) wheres.push({ col: "date_sent", expr: "gte", val: input.dateFrom });
        if (input.dateTo) wheres.push({ col: "date_sent", expr: "lte", val: input.dateTo });
        return ok(await mauticRequest(`/api/stats/push_notification_stats${statsQs({
          limit: input.limit, start: input.start,
          where: wheres, order: [{ col: input.orderBy, dir: input.orderByDir }],
        })}`));
      }

      // ── v1.6.0 ACTION ENDPOINTS ─────────────────────────────────
      case "mautic_send_notification_to_contact": {
        const input = z.object({
          notificationId: z.number().int().positive(),
          contactId: z.number().int().positive(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/notifications/${input.notificationId}/contact/${input.contactId}/send`, { method: "POST" }));
      }

      case "mautic_send_message_to_contact": {
        const input = z.object({
          messageId: z.number().int().positive(),
          contactId: z.number().int().positive(),
        }).parse(args ?? {});
        return ok(await mauticRequest(`/api/messages/${input.messageId}/contact/${input.contactId}/send`, { method: "POST" }));
      }

      // ── v1.6.0 FORM MANAGEMENT ──────────────────────────────────
      case "mautic_create_form_field": {
        const input = z.object({
          formId: z.number().int().positive(),
          label: z.string(),
          type: z.string(),
          alias: z.string().optional(),
          defaultValue: z.string().optional(),
          isRequired: z.boolean().optional(),
          validationMessage: z.string().optional(),
          order: z.number().int().optional(),
          properties: z.record(z.any()).optional(),
          leadField: z.string().optional(),
        }).parse(args ?? {});
        const { formId, ...payload } = input;
        return ok(await mauticRequest(`/api/forms/${formId}/fields/new`, {
          method: "POST", body: JSON.stringify(stripUndefined(payload)),
        }));
      }

      case "mautic_create_form_action": {
        const input = z.object({
          formId: z.number().int().positive(),
          name: z.string(),
          type: z.string(),
          order: z.number().int().optional(),
          properties: z.record(z.any()).optional(),
        }).parse(args ?? {});
        const { formId, ...payload } = input;
        return ok(await mauticRequest(`/api/forms/${formId}/actions/new`, {
          method: "POST", body: JSON.stringify(stripUndefined(payload)),
        }));
      }

      // ── v1.6.0 BATCH OPERATIONS ─────────────────────────────────
      case "mautic_batch_remove_contacts_from_segment": {
        const input = z.object({
          segmentId: z.number().int().positive(),
          contactIds: z.array(z.number().int().positive()),
        }).parse(args ?? {});
        const results = [];
        for (const contactId of input.contactIds) {
          try {
            const r = await mauticRequest(`/api/segments/${input.segmentId}/contact/${contactId}/remove`, { method: "POST" });
            results.push({ contactId, success: true, response: r });
          } catch (err) {
            results.push({ contactId, success: false, error: err.message });
          }
        }
        return ok({ segmentId: input.segmentId, totalRequested: input.contactIds.length, results });
      }

      // ── v1.7.0 NEW HANDLERS ─────────────────────────────────────
      case "mautic_track_custom_event": {
        const input = z.object({
          contactEmail: z.string(),
          eventName: z.string(),
          eventData: z.record(z.any()).optional(),
          contactFields: z.record(z.any()).optional(),
        }).parse(args ?? {});
        const mauticBase = baseUrl.replace(/\/$/, "");
        const payload = {
          mautic_device_id: `mcp-${Date.now()}`,
          email: input.contactEmail,
          tags: {},
        };
        if (input.contactFields) {
          Object.assign(payload, input.contactFields);
        }
        // Build the event tracking payload
        const trackPayload = {
          ...payload,
          "mautic_event": [{
            name: input.eventName,
            ...(input.eventData || {}),
          }],
        };
        // This is a public endpoint, no auth needed, but we send it anyway if available
        const res = await fetch(`${mauticBase}/mtc/event`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(trackPayload),
        });
        const text = await res.text();
        let data;
        try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
        return ok({ status: res.status, data, eventName: input.eventName, contactEmail: input.contactEmail });
      }

      case "mautic_campaign_force_reentry": {
        const input = z.object({
          campaignId: z.number().int().positive(),
          contactId: z.number().int().positive(),
        }).parse(args ?? {});
        // Step 1: Remove contact from campaign
        let removeResult;
        try {
          removeResult = await mauticRequest(`/api/campaigns/${input.campaignId}/contact/${input.contactId}/remove`, { method: "POST" });
        } catch (err) {
          removeResult = { error: err.message };
        }
        // Step 2: Re-add contact to campaign
        const addResult = await mauticRequest(`/api/campaigns/${input.campaignId}/contact/${input.contactId}/add`, { method: "POST" });
        return ok({
          message: `Contact ${input.contactId} removed and re-added to campaign ${input.campaignId}`,
          removeResult,
          addResult,
        });
      }

      case "mautic_get_stats_table_columns": {
        const input = z.object({
          table: z.string(),
        }).parse(args ?? {});
        const data = await mauticRequest(`/api/stats/${encodeURIComponent(input.table)}?limit=1`);
        // Extract column names from the first row
        const stats = data?.stats || {};
        const rows = Object.values(stats)?.[0] || data?.stats || [];
        const firstRow = Array.isArray(rows) ? rows[0] : null;
        const columns = firstRow ? Object.keys(firstRow) : [];
        return ok({
          table: input.table,
          columns,
          sampleRow: firstRow,
          totalFound: data?.total || data?.count || (Array.isArray(rows) ? rows.length : 0),
        });
      }

      case "mautic_contact_gdpr_erase": {
        const input = z.object({
          contactId: z.number().int().positive(),
          additionalFields: z.array(z.string()).optional(),
        }).parse(args ?? {});
        const standardFields = [
          "firstname", "lastname", "email", "phone", "mobile",
          "address1", "address2", "city", "state", "zipcode", "country",
          "company", "position", "title", "fax", "website",
          "facebook", "twitter", "linkedin", "instagram", "skype",
        ];
        const allFields = [...standardFields, ...(input.additionalFields || [])];
        const blankPayload = {};
        for (const field of allFields) blankPayload[field] = "";
        blankPayload.overwriteWithBlank = true;
        const result = await mauticRequest(`/api/contacts/${input.contactId}/edit`, {
          method: "PATCH",
          body: JSON.stringify(blankPayload),
        });
        return ok({
          message: `GDPR erasure completed for contact ${input.contactId}`,
          fieldsErased: allFields,
          contactId: input.contactId,
          result,
        });
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (err) {
    return fail(err);
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
