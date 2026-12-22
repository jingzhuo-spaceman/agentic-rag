import {defineTheme} from '@astryxdesign/core/theme';
import {neutralTheme} from '@astryxdesign/theme-neutral/built';

export const knowledgeTheme = defineTheme({
  name: 'knowledge',
  extends: neutralTheme,
  tokens: {
    '--color-background-body': ['#f7f8fb', '#171a21'],
    '--color-background-surface': ['#ffffff', '#20242c'],
    '--color-background-card': ['#ffffff', '#252a34'],
    '--color-background-popover': ['#ffffff', '#252a34'],
    '--color-background-muted': ['#f1f3f7', '#2d333e'],
    '--color-background-inverted': ['#171a21', '#f4f6fb'],
    '--color-accent': ['#3157e8', '#8aa4ff'],
    '--color-accent-muted': ['#eef2ff', '#2b3764'],
    '--color-on-accent': ['#ffffff', '#171a21'],
    '--color-text-primary': ['#1d2433', '#f4f6fb'],
    '--color-text-secondary': ['#667085', '#b8c0d1'],
    '--color-text-disabled': ['#7a7d7d', '#858887'],
    '--color-text-accent': ['#3157e8', '#8aa4ff'],
    '--color-icon-primary': ['#1d2433', '#f4f6fb'],
    '--color-icon-secondary': ['#667085', '#b8c0d1'],
    '--color-icon-disabled': ['#7a7d7d', '#858887'],
    '--color-icon-accent': ['#3157e8', '#8aa4ff'],
    '--color-border': ['#e3e7ef', '#3a424f'],
    '--color-border-emphasized': ['#cbd3e2', '#596579'],
    '--color-border-control': ['#b9c3d4', '#68758a'],
  },
});
