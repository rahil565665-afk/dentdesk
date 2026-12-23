export interface ProviderIntegrationStatus {
  configured: boolean;
  updatedAt?: string;
  note?: string;
  /** Persisted so credentials and non-secret selectors can be saved separately. */
  apiKeyConfigured?: boolean;
  voiceIdConfigured?: boolean;
  selectorConfigured?: boolean;
}

export function cartesiaIntegrationStatus(
  previous: ProviderIntegrationStatus,
  input: { apiKeyProvided: boolean; voiceIdConfigured: boolean; updatedAt: string },
): ProviderIntegrationStatus {
  const apiKeyConfigured = Boolean(previous.apiKeyConfigured ?? previous.configured) || input.apiKeyProvided;
  return {
    configured: apiKeyConfigured && input.voiceIdConfigured,
    apiKeyConfigured,
    voiceIdConfigured: input.voiceIdConfigured,
    updatedAt: input.updatedAt,
    note: 'Cartesia key and voice ID are stored for this firm.',
  };
}

export function calcomIntegrationStatus(
  previous: ProviderIntegrationStatus,
  input: { apiKeyProvided: boolean; selectorConfigured: boolean; updatedAt: string },
): ProviderIntegrationStatus {
  const apiKeyConfigured = Boolean(previous.apiKeyConfigured ?? previous.configured) || input.apiKeyProvided;
  return {
    configured: apiKeyConfigured && input.selectorConfigured,
    apiKeyConfigured,
    selectorConfigured: input.selectorConfigured,
    updatedAt: input.updatedAt,
    note: 'Cal.com key and event selector are stored for this firm.',
  };
}
