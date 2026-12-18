import {defineTheme} from '@astryxdesign/core/theme';
import {neutralTheme} from '@astryxdesign/theme-neutral/built';

export const knowledgeTheme = defineTheme({
  name: 'knowledge',
  extends: neutralTheme,
  tokens: {
    '--color-background-body': ['#f7f7f5', '#17191b'],
    '--color-background-surface': ['#ffffff', '#222426'],
    '--color-background-card': ['#ffffff', '#27292b'],
    '--color-background-popover': ['#ffffff', '#27292b'],
    '--color-background-muted': ['#eeeeec', '#303234'],
    '--color-background-inverted': ['#17191b', '#f2f2f0'],
    '--color-accent': ['#9c432e', '#efa589'],
    '--color-accent-muted': ['#f5e8e3', '#49332e'],
    '--color-on-accent': ['#ffffff', '#17191b'],
    '--color-text-primary': ['#17191b', '#f2f2f0'],
    '--color-text-secondary': ['#505354', '#c1c2c0'],
    '--color-text-disabled': ['#7a7d7d', '#858887'],
    '--color-text-accent': ['#9c432e', '#efa589'],
    '--color-icon-primary': ['#17191b', '#f2f2f0'],
    '--color-icon-secondary': ['#505354', '#c1c2c0'],
    '--color-icon-disabled': ['#7a7d7d', '#858887'],
    '--color-icon-accent': ['#9c432e', '#efa589'],
    '--color-border': ['#dededb', '#414345'],
    '--color-border-emphasized': ['#c5c6c3', '#606263'],
    '--color-border-control': ['#747776', '#929594'],
  },
});
