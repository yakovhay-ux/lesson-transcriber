const fs = require('fs');

function replaceColors(filePath) {
  let content = fs.readFileSync(filePath, 'utf8');
  content = content.replace(/slate-/g, 'sky-');
  fs.writeFileSync(filePath, content);
}

replaceColors('./src/App.tsx');
replaceColors('./src/index.css');

console.log('Colors updated to sky');
