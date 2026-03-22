const fs = require('fs');
const path = './src/App.tsx';
let content = fs.readFileSync(path, 'utf8');

// Container
content = content.replace(
  '<div className="w-full md:w-48 shrink-0 flex flex-col gap-2 md:gap-3 pb-2 md:pb-0 md:pl-4">',
  '<div className="w-full md:w-48 shrink-0 flex flex-col gap-2 md:gap-3 pb-2 md:pb-0 md:pl-4 overflow-x-auto hide-scrollbar">'
);
content = content.replace(
  '<div className="flex flex-wrap md:flex-col gap-2 md:gap-3">',
  '<div className="flex md:flex-col gap-2 md:gap-3 w-max md:w-full pb-1 md:pb-0">'
);

// Buttons
const oldBtnClass = 'flex-auto md:w-full text-right px-3 py-2 md:px-4 md:py-3 text-sm md:text-base font-medium transition-all rounded-lg flex items-center justify-center md:justify-between gap-2 border shadow-sm';
const newBtnClass = 'whitespace-nowrap shrink-0 md:w-full text-right px-3 py-1.5 md:px-4 md:py-3 text-xs md:text-base font-medium transition-all rounded-lg flex items-center justify-center md:justify-between gap-2 border shadow-sm';

content = content.replace(new RegExp(oldBtnClass.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), newBtnClass);

// For the draggable folder item
const oldFolderClass = 'relative flex-auto md:w-full flex items-center justify-between gap-1 transition-all rounded-lg border shadow-sm cursor-grab active:cursor-grabbing';
const newFolderClass = 'relative whitespace-nowrap shrink-0 md:w-full flex items-center justify-between gap-1 transition-all rounded-lg border shadow-sm cursor-grab active:cursor-grabbing';

content = content.replace(new RegExp(oldFolderClass.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), newFolderClass);

// Inside the folder item, the button
const oldFolderBtnClass = 'flex-1 text-right px-3 py-2 md:px-4 md:py-3 text-sm md:text-base font-medium flex items-center justify-between gap-2';
const newFolderBtnClass = 'flex-1 text-right px-3 py-1.5 md:px-4 md:py-3 text-xs md:text-base font-medium flex items-center justify-between gap-2';

content = content.replace(new RegExp(oldFolderBtnClass.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), newFolderBtnClass);

fs.writeFileSync(path, content);
console.log('Done');
