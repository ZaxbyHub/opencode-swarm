import sys
from pathlib import Path
for line in (Path(sys.argv[1])/'02-reproduction.md').read_text().splitlines():
    f=[v.strip() for v in line.split('|')]
    if len(f)==10 and f[1].startswith('AC') and f[1][2:].isdigit(): print('\t'.join(f[1:6]))
