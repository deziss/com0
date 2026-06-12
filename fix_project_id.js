const fs = require('fs');
const glob = require('glob');
const path = require('path');

const files = glob.sync('apps/dashboard/app/\\(app\\)/\\[tenant\\]/\\[project\\]/**/*.tsx');

let patched = 0;
for (const file of files) {
  let content = fs.readFileSync(file, 'utf8');
  let original = content;
  
  // Find disabled={...} that don't check !projectId but the file has a useMutation with ${projectId}
  // This is too complex for regex.
  // Instead, let's inject `if (!projectId) throw new Error('Project not loaded');` into mutationFn
  // if it uses `${projectId}`.
  
  content = content.replace(/mutationFn:\s*(?:async\s*)?(?:\([^)]*\)|[a-zA-Z0-9_]+)\s*=>\s*api(?:<[^>]+>)?\(\{([\s\S]*?)path:\s*`[^`]*\$\{projectId\}[^`]*`([\s\S]*?)\}\)/g, (match, before, after) => {
    // If it's a direct arrow function returning api()
    // We need to convert it to a block.
    return match.replace(/mutationFn:\s*(async\s*)?(?:\([^)]*\)|[a-zA-Z0-9_]+)\s*=>\s*(api(?:<[^>]+>)?\(\{[\s\S]*?\})\)/, (m, asyncKeyword, apiCall) => {
      const asyncStr = asyncKeyword ? 'async ' : '';
      return `mutationFn: ${asyncStr}() => {\n      if (!projectId) throw new Error('Project not loaded');\n      return ${apiCall});\n    }`;
    });
  });

  // Also replace `mutationFn: (id: string) => api({` etc.
  content = content.replace(/mutationFn:\s*(?:async\s*)?\(([^)]*)\)\s*=>\s*(api(?:<[^>]+>)?\(\{[\s\S]*?path:\s*`[^`]*\$\{projectId\}[^`]*`[\s\S]*?\})\)/g, (match, args, apiCall) => {
    const asyncStr = match.includes('async') ? 'async ' : '';
    return `mutationFn: ${asyncStr}(${args}) => {\n      if (!projectId) throw new Error('Project not loaded');\n      return ${apiCall});\n    }`;
  });

  if (content !== original) {
    fs.writeFileSync(file, content);
    patched++;
    console.log(`Patched ${file}`);
  }
}
console.log(`Total patched: ${patched}`);
