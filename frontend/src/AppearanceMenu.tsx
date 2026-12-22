import { DropdownMenu, DropdownMenuRadioGroup, DropdownMenuRadioItem } from '@astryxdesign/core/DropdownMenu';
import { Monitor, Moon, Sun } from 'lucide-react';

export type Appearance = 'light' | 'dark' | 'system';
export const appearanceKey = 'rag.appearance';

const options = [
  { value: 'light', label: '浅色', Icon: Sun },
  { value: 'dark', label: '深色', Icon: Moon },
  { value: 'system', label: '跟随系统', Icon: Monitor },
] as const;

export function parseAppearance(value: string | null): Appearance {
  return value === 'light' || value === 'dark' ? value : 'system';
}

export function AppearanceMenu({ mode, onChange }: { mode: Appearance; onChange: (mode: Appearance) => void }) {
  const active = options.find(({ value }) => value === mode) ?? options[2];
  return <DropdownMenu
    alignment="end" menuWidth={152} hasChevron={false}
    button={{ label: '外观', variant: 'ghost', isIconOnly: true, tooltip: `外观：${active.label}`, icon: <active.Icon size={18} /> }}
  >
    <DropdownMenuRadioGroup label="外观模式" value={mode} onChange={(value) => onChange(parseAppearance(value))}>
      {options.map(({ value, label, Icon }) => <DropdownMenuRadioItem key={value} value={value} label={label} icon={<Icon size={16} />} />)}
    </DropdownMenuRadioGroup>
  </DropdownMenu>;
}
