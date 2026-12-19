import { createContext, useContext } from 'react';
import type { useMihomoPanelController } from './useMihomoPanelController';

export type MihomoPanelController = ReturnType<typeof useMihomoPanelController>;

export const MihomoPanelContext = createContext<MihomoPanelController | null>(null);

export function useMihomoPanel(): MihomoPanelController {
  const value = useContext(MihomoPanelContext);
  if (!value) throw new Error('useMihomoPanel must be used inside MihomoPanel');
  return value;
}
