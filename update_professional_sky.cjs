const fs = require('fs');
const pathApp = './src/App.tsx';
const pathCss = './src/index.css';

function updateColors(content) {
  return content
    .replace(/text-sky-900/g, 'text-slate-900')
    .replace(/text-sky-800/g, 'text-slate-800')
    .replace(/text-sky-700/g, 'text-slate-700')
    .replace(/text-sky-600/g, 'text-slate-600')
    .replace(/text-sky-500/g, 'text-slate-500')
    .replace(/text-sky-400/g, 'text-slate-400')
    .replace(/border-sky-100/g, 'border-slate-100')
    .replace(/border-sky-200/g, 'border-slate-200')
    .replace(/border-sky-300/g, 'border-slate-300')
    .replace(/bg-sky-50/g, 'bg-slate-50')
    .replace(/bg-sky-100/g, 'bg-sky-50') // make the main background very light sky
    .replace(/bg-sky-200/g, 'bg-slate-100')
    .replace(/bg-sky-300/g, 'bg-slate-200');
}

let appContent = fs.readFileSync(pathApp, 'utf8');
appContent = updateColors(appContent);
fs.writeFileSync(pathApp, appContent);

let cssContent = fs.readFileSync(pathCss, 'utf8');
cssContent = updateColors(cssContent);
fs.writeFileSync(pathCss, cssContent);

console.log('Done');
