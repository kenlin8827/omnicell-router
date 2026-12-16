import { describe, expect, it } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { EngineLogo } from './EngineLogo';

describe('EngineLogo', () => {
  it('renders a plugin logo API path directly', () => {
    const { container } = render(<EngineLogo logo="/api/admin/plugins/strata-engine/logo" />);
    expect(container.querySelector('img')?.getAttribute('src')).toBe('/api/admin/plugins/strata-engine/logo');
  });

  it('resolves a bundled relative asset against BASE_URL', () => {
    const { container } = render(<EngineLogo logo="engine-logos/llamacpp.svg" />);
    expect(container.querySelector('img')?.getAttribute('src')).toContain('engine-logos/llamacpp.svg');
  });

  it('falls back to a HardDrive icon when logo is absent', () => {
    const { container } = render(<EngineLogo />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('svg')).not.toBeNull();
  });

  it('falls back to a HardDrive icon when the image fails to load', () => {
    const { container } = render(<EngineLogo logo="/api/admin/plugins/missing/logo" />);
    fireEvent.error(container.querySelector('img')!);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('svg')).not.toBeNull();
  });
});
