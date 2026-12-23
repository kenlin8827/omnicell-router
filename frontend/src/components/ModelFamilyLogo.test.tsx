import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ModelFamilyLogo } from './ModelFamilyLogo';

describe('ModelFamilyLogo', () => {
  it('draws the family svg when the identity matches a family', () => {
    const { container } = render(<ModelFamilyLogo name="Qwen3-8B" />);
    expect(container.querySelector('img')?.getAttribute('src')).toContain('model-logos/qwen.svg');
  });

  it('falls back to the identity initial when no family matches', () => {
    render(<ModelFamilyLogo name="Ornith-1.0-9B" />);
    expect(screen.getByText('O')).toBeTruthy();
  });

  it('falls back to the provider mark for an unmatched hosted model', () => {
    const { container } = render(<ModelFamilyLogo name="Ornith-1.0-9B" providerId="openai" />);
    expect(container.querySelector('img')?.getAttribute('src')).toContain('provider-logos/openai.svg');
  });

  it('steps from the provider mark to the initial when the mark fails', () => {
    const { container } = render(<ModelFamilyLogo name="Ornith-1.0-9B" providerId="openai" />);
    fireEvent.error(container.querySelector('img')!);
    expect(screen.getByText('O')).toBeTruthy();
  });

  it('falls back to a letter when the family artwork fails to load', () => {
    const { container } = render(<ModelFamilyLogo name="Qwen3-8B" />);
    fireEvent.error(container.querySelector('img')!);
    expect(screen.getByText('Q')).toBeTruthy();
  });

  it('renders nothing when there is no identity to initial', () => {
    const { container } = render(<ModelFamilyLogo />);
    expect(container.firstChild).toBeNull();
  });
});
