import React from 'react';
import { MonitorSmartphone } from 'lucide-react';
import { BrandIcon } from '../../../components/BrandIcons';

/** Family ids are not always the same as the brand asset names. */
const BRAND_FOR_FAMILY: Record<string, string> = {
  'claude-code': 'claude',
  chatgpt: 'codex',
  'openai-node': 'codex',
  'openai-python': 'codex',
  'google-genai': 'google',
};

export const ClientFamilyIcon: React.FC<{ id: string; size?: number }> = ({ id, size = 16 }) => (
  <BrandIcon
    name={BRAND_FOR_FAMILY[id] ?? id}
    size={size}
    fallback={<MonitorSmartphone size={size} aria-hidden style={{ flexShrink: 0 }} />}
  />
);
