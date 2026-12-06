export const AI_EXTRACTOR_DEFAULT_ENABLED = false;

export interface AiExtractorCostEstimate {
  enabled: boolean;
  provider: string;
  estimatedMonthlyUsdFor1kSessions: number;
  estimatedPerEventUsd: number;
  note: string;
}

export function estimateAiExtractorCost(): AiExtractorCostEstimate {
  return {
    enabled: AI_EXTRACTOR_DEFAULT_ENABLED,
    provider: 'disabled (optional external LLM disabled by default)',
    estimatedMonthlyUsdFor1kSessions: 0,
    estimatedPerEventUsd: 0.0005,
    note: 'Disabled by default ($0 spent). If enabled in future after approval, estimated ~$0.50 per 1,000 sessions using compact batch extraction.',
  };
}

export async function runDisabledAiExtractor(): Promise<never> {
  throw new Error('AI extractor is disabled (ai_extractor_enabled=false). No paid API calls allowed.');
}
