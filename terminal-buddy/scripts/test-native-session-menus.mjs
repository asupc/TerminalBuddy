import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import ts from 'typescript';
import { rolldown } from 'rolldown';

const dir = process.argv[process.argv.indexOf('--browser-fixture') + 1];
assert(process.argv.includes('--browser-fixture') && dir, '需要 --browser-fixture <临时目录>');
mkdirSync(dir, { recursive: true });
const read = file => readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
const transpile = file => ts.transpileModule(read(file), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const mapping = {
  '../../stores/appStore': './store.js', '../../services/tauri': './store.js',
  '../agent-chat/AgentIcon': './icons.js', 'lucide-react': './icons.js',
  './context-menu': './menu.js', '../../../utils/contextMenu': './position.js',
};
const rewrite = code => code.replace(/import ['"][^'"]+\.css['"];?/g, '').replace(
  /from (["'])([^"']+)\1/g,
  (all, _quote, name) => mapping[name] ? `from '${mapping[name]}'`
    : ['react', 'react-dom', 'react/jsx-runtime'].includes(name) ? `from ${JSON.stringify(fileURLToPath(import.meta.resolve(name)))}` : all,
);
writeFileSync(path.join(dir, 'menu.js'), rewrite(transpile('components/shared/context-menu/AppContextMenu.tsx')));
writeFileSync(path.join(dir, 'models.js'), rewrite(transpile('components/shared/ClaudeModelMenuSection.tsx')));
writeFileSync(path.join(dir, 'position.js'), transpile('utils/contextMenu.ts'));
writeFileSync(path.join(dir, 'icons.js'), 'export const Check=()=>null, ChevronRight=()=>null, ServerCog=()=>null, AgentIcon=()=>null;');
writeFileSync(path.join(dir, 'store.js'), `
  const state={claudeLaunchTargetsLoaded:true,codexProviderState:null,claudeLaunchTargets:[
    {providerId:'default',providerName:'默认供应商',isDefault:true,models:[{id:'default-model',effort:'高'}]},
    {providerId:'other',providerName:'其他供应商',isDefault:false,models:[{id:'other-model',effort:'中'}]},
  ]};
  export const useAppStore=selector=>selector(state);
  export const codexModelVariants=provider=>provider.models;
`);
writeFileSync(path.join(dir, 'entry.js'), `
  import React,{useState} from ${JSON.stringify(fileURLToPath(import.meta.resolve('react')))};
  import {createRoot} from ${JSON.stringify(fileURLToPath(import.meta.resolve('react-dom/client')))};
  import {AppContextMenu,AppContextMenuScope} from './menu.js';
  import {ClaudeModelMenuSection} from './models.js';
  window.picks=[];
  function App(){
    const [open,setOpen]=useState(true);
    const close=()=>setOpen(false);
    const content=React.createElement(ClaudeModelMenuSection,{
      mode:'flat-default',submenuClassName:'forwarded-submenu',onGotoProviders:()=>{},
      onPickModel:(providerId,modelId)=>{window.picks.push({providerId,modelId});close();},
    });
    if(!open)return React.createElement('div',null,'已关闭');
    return location.hash==='#custom'
      ? React.createElement('div',{className:'custom-menu',style:{position:'fixed',left:20,top:20,zIndex:1200}},
          React.createElement(AppContextMenuScope,{onClose:close,zIndex:1200},content))
      : React.createElement(AppContextMenu,{x:20,y:20,zIndex:2200,onClose:close},content);
  }
  createRoot(document.getElementById('root')).render(React.createElement(App));
`);
const bundle = await rolldown({ input: path.join(dir, 'entry.js') });
await bundle.write({ file: path.join(dir, 'bundle.js'), format: 'iife' });
await bundle.close();
const css = read('components/shared/context-menu/AppContextMenu.css');
writeFileSync(path.join(dir, 'index.html'), `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><div id="root"></div><script src="bundle.js"></script></body></html>`);
// Both actual launch sites must install a branch provider, not only the test fixture.
assert.match(read('components/workspace/UnifiedWorkspaceNav.tsx'), /<AppContextMenu x=\{quickAiPopover.x\}/);
assert.match(read('components/shell/NewTerminalMenu.tsx'), /<AppContextMenuScope onClose=\{onClose\}/);
console.log('PASS: real menu fixture and launch-site provider wiring');
