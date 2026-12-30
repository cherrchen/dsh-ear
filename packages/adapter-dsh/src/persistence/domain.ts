/**
 * The durable storage-domain declaration for adapter-owned records.
 *
 * The domain is the plugin's own authority for `RuntimeBinding` persistence
 * (ADR-0007): it lives under the profile's `storages/` directory, isolated
 * per profile, and survives host restarts. Session logs hold only
 * `plugin:`-prefixed records written through `appendPluginRecord`; they are
 * replay hints, never the binding authority.
 *
 * Domain and table names must match upstream `UNIT_NAME_RE`
 * (`/^[a-z][a-z0-9_]*$/`) — no hyphens.
 */

import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { ZodType } from 'zod'
import { z } from 'zod'
import type { RuntimeBinding, RuntimeSessionId } from '@dsh-ear/contracts'

/**
 * Structural mirror of `RuntimeBinding`. Branded id fields are plain strings
 * at the durable boundary; the cast below is contained to this schema so the
 * rest of the adapter sees the branded contract type.
 */
const runtimeBindingSchema = z.object({
  sessionId: z.string().min(1),
  runtimeId: z.string().min(1),
  agentDefinitionId: z.string().min(1),
  externalSessionId: z.string().min(1).optional(),
  cwd: z.string().min(1),
  resumeStrategy: z.enum(['resume', 'load', 'none']),
  instructionsVersion: z.string().min(1).optional(),
  toolGuidanceSent: z.boolean().optional(),
  host: z
    .object({
      kind: z.string().min(1),
      ref: z.string().min(1),
    })
    .optional(),
  status: z.enum(['active', 'closed', 'unrecoverable']),
  createdAt: z.number().nonnegative(),
  updatedAt: z.number().nonnegative(),
  revision: z.number().int().nonnegative(),
})

/** The domain every adapter-dsh durable record lives under. */
export const externalAgentDomain = defineDomain({
  name: 'dsh_ear',
  version: 1,
  tables: {
    bindings: domainTable<RuntimeSessionId, RuntimeBinding>(
      runtimeBindingSchema as unknown as ZodType<RuntimeBinding>,
    ),
  },
})

/** Table names inside {@link externalAgentDomain}. */
export const BINDING_TABLE = 'bindings' as const
