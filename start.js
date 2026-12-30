const fs = require('fs');
const path = require('path');

function listDir(dir, depth = 0) {
  let out = '';
  let items = [];
  try { items = fs.readdirSync(dir); } catch (e) { return '  (não foi possível ler ' + dir + ')\n'; }
  for (const name of items) {
    if (name === 'node_modules' || name === '.git') continue;
    const full = path.join(dir, name);
    const isDir = fs.statSync(full).isDirectory();
    out += '  '.repeat(depth + 1) + (isDir ? '📁 ' : '📄 ') + name + '\n';
    if (isDir && depth < 2) out += listDir(full, depth + 1);
  }
  return out;
}

console.log('=== DIAGNÓSTICO PIPA 3D ===');
console.log('Pasta de execução: ' + __dirname);
console.log('Arquivos encontrados:\n' + listDir(__dirname));

const hasIndex = fs.existsSync(path.join(__dirname, 'public', 'index.html'));
console.log(hasIndex ? 'OK: public/index.html encontrado.' : 'ERRO: public/index.html NÃO encontrado. Crie a pasta public na raiz do repositório com o index.html dentro.');
console.log('===========================');

require('./server.js');
