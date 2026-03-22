const fs = require('fs');
const path = './src/App.tsx';
let content = fs.readFileSync(path, 'utf8');

content = content.replace('max-w-3xl mx-auto w-full', 'max-w-5xl mx-auto w-full');

fs.writeFileSync(path, content);
console.log('Done');
