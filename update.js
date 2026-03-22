const fs = require('fs');
const path = './src/App.tsx';
let content = fs.readFileSync(path, 'utf8');

// Replace colors
content = content.replace(/stone-/g, 'slate-');
content = content.replace(/emerald-/g, 'blue-');

// Remove the "גרסא 511" badge
content = content.replace(/<div className="bg-blue-100 text-blue-800 text-\[9px\] md:text-xs font-bold px-1\.5 md:px-2 py-0\.5 md:py-1\.5 rounded flex items-center border border-blue-200 shadow-sm">גרסא 511<\/div>/g, '');

// Update version
content = content.replace(/v5\.1\.3/g, 'v5.1.4');

// Fix abortTask function
const oldAbortTask = `  const abortTask = (id: string) => {
    if (abortControllers.current[id]) {
      abortControllers.current[id].abort();
      delete abortControllers.current[id];
      // Update state immediately for feedback
      updateHistoryItem(id, { 
        status: 'error', 
        statusMsg: 'העיבוד הופסק על ידי המשתמש'
      });
    }
  };`;

const newAbortTask = `  const abortTask = (id: string) => {
    if (abortControllers.current[id]) {
      abortControllers.current[id].abort();
      delete abortControllers.current[id];
    }
    // Update state immediately for feedback
    updateHistoryItem(id, { 
      status: 'error', 
      statusMsg: 'העיבוד הופסק על ידי המשתמש'
    });
  };`;

content = content.replace(oldAbortTask, newAbortTask);

fs.writeFileSync(path, content);
console.log('Done');
