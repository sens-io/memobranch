import { z } from 'zod';
import type { MemoryMeta } from './types.js';

export const feedbackSchema = z.object({
  helpful: z.number().int().nonnegative().safe(),
  harmful: z.number().int().nonnegative().safe(),
  lastUsed: z.string().datetime(),
}).strict();

export function rankingFactor(memory: MemoryMeta, now: number): number {
  const helpful = memory.feedback?.helpful ?? 0;
  const harmful = memory.feedback?.harmful ?? 0;
  const days = Math.max(0, now - Date.parse(memory.feedback?.lastUsed ?? memory.validatedAt)) / 86400000;
  const retention = 30 * (1 + memory.confidence + Math.log2(1 + helpful));
  const quality = 1 + 0.4 * (helpful - harmful) / (2 + helpful + harmful);
  return quality * (0.6 + 0.4 * Math.pow(0.5, days / retention));
}
