import React from 'react';
import { ModelFamilyLogo } from '../../components/ModelFamilyLogo';
import { comboOptionIcon } from '../../lib/modelRefBadge';

/** Model mark for a /tiers row: family glyph, then the serving provider,
 *  then the identity initial. Family matching uses the model segment so a
 *  host id cannot steal the glyph (`model-options.ts` `modelMark`). */
export const TierModelMark: React.FC<{
  id: string;
  name?: string;
  providerId?: string;
  logoMap: Record<string, string>;
  size?: number;
}> = ({ id, name, providerId, logoMap, size = 20 }) => {
  if (id.startsWith('combo:')) {
    return <>{comboOptionIcon()}</>;
  }
  const slash = id.indexOf('/');
  const provider = providerId || (slash > 0 ? id.slice(0, slash) : undefined);
  const modelId = slash > 0 ? id.slice(slash + 1) : id;
  const label = name || modelId;
  return (
    <ModelFamilyLogo
      name={label}
      repo={modelId}
      filename={modelId}
      fallbackName={label}
      providerId={provider}
      providerLogo={provider ? logoMap[provider] : undefined}
      size={size}
    />
  );
};
