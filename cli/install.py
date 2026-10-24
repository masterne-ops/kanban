#!/usr/bin/env python3
"""Install the portable CLI into a user-owned prefix without dependencies."""
import argparse,shutil
from pathlib import Path
p=argparse.ArgumentParser();p.add_argument('--prefix',default=str(Path.home()/'.local'));a=p.parse_args()
root=Path(a.prefix).expanduser().resolve();share=root/'share/kanban-cli';bindir=root/'bin'
share.mkdir(parents=True,exist_ok=True);bindir.mkdir(parents=True,exist_ok=True)
shutil.copyfile(Path(__file__).with_name('kanban_cli.py'),share/'kanban_cli.py')
launcher=bindir/'kanban'
if launcher.exists() and 'kanban-cli' not in launcher.read_text():raise SystemExit('目标已存在且不是本工具，未覆盖：'+str(launcher))
launcher.write_text('#!/usr/bin/env python3\nimport sys\nsys.path.insert(0,'+repr(str(share))+')\nfrom kanban_cli import main\nraise SystemExit(main())\n');launcher.chmod(0o755)
print('Installed:',launcher)
