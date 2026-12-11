import { z } from 'zod';
import type { PlayerPortfolio } from '@markettrader/shared';

/**
 * Shared error envelope used by every documented response.
 * Some routes return `{ error: ZodIssue[] }` from Fastify's validator; we expose
 * a permissive shape rather than try to model ZodIssue in the OpenAPI spec.
 */
export const errorResponseSchema = z.object({
  error: z.unknown().optional(),
  code: z.string().optional(),
  message: z.string().optional(),
});

export type ErrorResponse = z.infer<typeof errorResponseSchema>;

/** One element of {@link playerPortfolioSchema}'s holdings; mirrors `EnrichedHolding`. */
const enrichedHoldingSchema = z.object({
  symbol: z.string(),
  quantity: z.number().int(),
  reservedQuantity: z.number().int().describe('Shares open sell orders hold; still owned and valued.'),
  avgCostBasis: z.number(),
  currentPrice: z
    .number()
    .describe('The quoted price, unless priceStatus is "unavailable": then it is the average cost, not a price.'),
  marketValue: z
    .number()
    .describe('quantity × currentPrice; the carrying value at cost when priceStatus is "unavailable".'),
  unrealizedPnL: z.number().describe('0 and meaningless when priceStatus is "unavailable".'),
  unrealizedPnLPercent: z.number().describe('0 and meaningless when priceStatus is "unavailable".'),
  priceStatus: z
    .enum(['live', 'delayed', 'unavailable'])
    .describe(
      'live: a fresh quote. delayed: a recent cached quote served while the upstream rate-limits. ' +
        'unavailable: no quote; the holding is carried at average cost.',
    ),
});

/**
 * Response body of both portfolio reads. `satisfies` and the typed `send` check
 * it against {@link PlayerPortfolio} both ways, so the two cannot drift; the
 * serializer would otherwise drop any field missing here.
 */
export const playerPortfolioSchema = z.object({
  cashBalance: z.number(),
  holdings: z.array(enrichedHoldingSchema),
  totalValue: z.number().describe('cashBalance + every holding\'s marketValue + reservedCash.'),
  reservedCash: z.number().describe('Cash open buy orders took out of cashBalance; included in totalValue.'),
}) satisfies z.ZodType<PlayerPortfolio>;
