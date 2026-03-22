const fs = require('fs');

const content = fs.readFileSync('src/App.tsx', 'utf8');
const lines = content.split('\n');

const startIndex = 1756;
const endIndex = 1770;

const replacement = `                                <motion.div 
                                  initial={{ opacity: 0, y: -10, scale: 0.95 }}
                                  animate={{ opacity: 1, y: 0, scale: 1 }}
                                  exit={{ opacity: 0, y: -10, scale: 0.95 }}
                                  transition={{ duration: 0.15, ease: "easeOut" }}
                                  className="absolute left-0 mt-1 w-32 bg-white rounded-lg shadow-lg border border-slate-200 py-1 z-20"
                                >
                                  <button
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setEditingFolder(folder);
                                      setEditFolderName(folder);
                                      setActiveFolderMenu(null);
                                    }}
                                    className="w-full text-right px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-50 flex items-center gap-2"
                                  >
                                    <Edit2 size={14} /> שינוי שם
                                  </button>
                                  <button
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setFolderToDelete(folder);
                                      setActiveFolderMenu(null);
                                    }}
                                    className="w-full text-right px-3 py-1.5 text-sm text-red-600 hover:bg-red-50 flex items-center gap-2"
                                  >
                                    <Trash2 size={14} /> מחיקה
                                  </button>
                                </motion.div>
                              </>
                            )}
                          </AnimatePresence>
                        </div>
                      </>
                    )}
                  </div>
                ))}`;

lines.splice(startIndex, endIndex - startIndex + 1, replacement);

fs.writeFileSync('src/App.tsx', lines.join('\n'));
console.log('Replaced successfully');
