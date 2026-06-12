import os
import re

files = []
base_dir = 'apps/dashboard/app/(app)/[tenant]/[project]'
for root, dirs, filenames in os.walk(base_dir):
    for filename in filenames:
        if filename.endswith('.tsx'):
            files.append(os.path.join(root, filename))

# Matches mutationFn: () => api(...) or mutationFn: async (id) => api(...)
# Group 1: async or empty
# Group 2: args
# Group 3: the entire api(...) call
pattern = re.compile(
    r'mutationFn:\s*(async\s*)?\(([^)]*)\)\s*=>\s*(api(?:<[^>]+>)?\([\s\S]*?path:\s*`[^`]*\$\{projectId\}[^`]*`[\s\S]*?\}\))',
    re.MULTILINE
)

patched_count = 0

for file_path in files:
    with open(file_path, 'r') as f:
        content = f.read()
    
    # We only want to patch if the replacement is made
    def repl(m):
        async_str = m.group(1) if m.group(1) else ''
        args = m.group(2)
        api_call = m.group(3)
        return f"mutationFn: {async_str}({args}) => {{\n      if (!projectId) throw new Error('Project not loaded');\n      return {api_call};\n    }}"
    
    new_content, count = pattern.subn(repl, content)
    
    if count > 0:
        with open(file_path, 'w') as f:
            f.write(new_content)
        patched_count += 1
        print(f"Patched {count} instances in {file_path}")

print(f"Total patched files: {patched_count}")
