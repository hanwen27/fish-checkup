import { readFileSync, writeFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const file = new URL('dist/webui.js', root);
let ui = readFileSync(file, 'utf8');
const start = '/* FISH_WATCH_UI_START */';
const end = '/* FISH_WATCH_UI_END */';
if (ui.includes(start)) ui = ui.slice(0, ui.indexOf(start)) + ui.slice(ui.indexOf(end) + end.length);
const marker = '\n/* GROUPED_UI_START */';
const source = readFileSync(new URL('src/fish-watch-webui.mjs', root), 'utf8').replaceAll('export function ', 'function ');
const insertAt = ui.includes(marker) ? ui.indexOf(marker) : ui.indexOf('\nexport default {');
if (insertAt < 0) throw Error('Missing insert marker for fish-watch');
ui = ui.slice(0, insertAt).trimEnd() + `\n\n${start}\n${source.trim()}\n${end}\n` + ui.slice(insertAt);
writeFileSync(file, ui);

const cssFile = new URL('dist/webui.css', root);
let css = readFileSync(cssFile, 'utf8');
const cssStart = '/* FISH_WATCH_STYLE_START */';
const cssEnd = '/* FISH_WATCH_STYLE_END */';
if (css.includes(cssStart)) css = css.slice(0, css.indexOf(cssStart)) + css.slice(css.indexOf(cssEnd) + cssEnd.length);
css = css.trimEnd() + '\n\n' + readFileSync(new URL('src/fish-watch-webui.css', root), 'utf8').trim() + '\n';
writeFileSync(cssFile, css);
console.log('Synchronized Fish Watch UI and stylesheet.');
