import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Theme } from '@astryxdesign/core/theme';
import '@astryxdesign/core/reset.css';
import '@astryxdesign/core/astryx.css';
import { themes, defaultThemeSlug } from '../../astryx-themes.ts';
import { App } from './App.js';
import { AppearanceMenu, appearanceKey, parseAppearance } from './AppearanceMenu.js';
import type { Appearance } from './AppearanceMenu.js';
import './style.css';

function KnowledgeApp() {
  const [mode, setMode] = useState<Appearance>(() => {
    try { return parseAppearance(localStorage.getItem(appearanceKey)); }
    catch { return 'system'; }
  });

  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === appearanceKey || event.key === null) setMode(parseAppearance(event.newValue));
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);

  function changeMode(next: Appearance) {
    setMode(next);
    try { localStorage.setItem(appearanceKey, next); }
    catch { /* The selected mode still applies in this tab. */ }
  }

  return <Theme theme={themes[defaultThemeSlug]} mode={mode}>
    <App appearance={<AppearanceMenu mode={mode} onChange={changeMode} />} />
  </Theme>;
}

createRoot(document.getElementById('root')!).render(<StrictMode><KnowledgeApp /></StrictMode>);
