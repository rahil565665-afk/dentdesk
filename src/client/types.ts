export interface Company {
  id: string;
  slug: string;
  name: string;
  agentUrl?: string;
  connectionStatus?: 'connected' | 'disconnected';
  created_at?: string;
  integration_status?: Record<string, unknown>;
  business_type: string;
  is_active: boolean;
  timezone: string;
  receptionist_config: { firm_name?: string; practice_areas?: string[]; jurisdictions?: string[]; greeting?: string; knowledge_base?: string; voice_output_mode?: 'native' | 'cartesia'; faqs?: Array<{ question: string; answer: string }>; transfer_enabled?: boolean; working_hours?: Record<string, { enabled: boolean; start: string; end: string }> };
}

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  isPlatformAdmin: boolean;
}

export interface IntegrationStatus {
  configured: boolean;
  metadata?: Record<string, unknown>;
}

export type VoiceStatus = 'idle' | 'waking' | 'connecting' | 'listening' | 'processing' | 'speaking' | 'transfer_requested' | 'disconnected' | 'error';
