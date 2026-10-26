#!/usr/bin/env python3
"""Kanban host agent: Python 3.8+, standard library, outbound HTTPS only.
No command arguments, environment variables, files or credentials are collected.
"""
import argparse
import datetime
import json
import os
from pathlib import Path
import platform
import re
import shutil
import socket
import subprocess
import sys
import time
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import Request, build_opener, HTTPRedirectHandler

VERSION = '1.0.0'
DEFAULT_DIR = Path.home() / '.kanban-host'


def run(args, timeout=20):
    result = subprocess.run(args, capture_output=True, text=True, timeout=timeout, errors='replace')
    if result.returncode:
        raise RuntimeError(Path(args[0]).name + ' 采集失败')
    return result.stdout


def powershell(script):
    return run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;' + script], 40)


def percent(used, total):
    return round(max(0, min(100, used / total * 100)), 1) if total else None


def collect():
    system = platform.system()
    report = {'schema': 1, 'hostname': socket.gethostname(), 'os': system, 'release': platform.release(),
              'arch': platform.machine(), 'agentVersion': VERSION, 'cpuCount': os.cpu_count(),
              'services': [], 'addresses': [], 'warnings': []}
    try:
        report['addresses'] = sorted({x[4][0] for x in socket.getaddrinfo(socket.gethostname(), None) if not x[4][0].startswith(('127.', '::1'))})[:32]
    except OSError:
        pass
    disk = shutil.disk_usage(Path.home().anchor)
    report.update(diskTotal=disk.total, diskPercent=percent(disk.used, disk.total))
    if system == 'Windows':
        try:
            value = json.loads(powershell('''$o=Get-CimInstance Win32_OperatingSystem;
$p=@{};Get-Process|ForEach-Object{$p[[int]$_.Id]=$_.ProcessName};
$l=@(Get-NetTCPConnection -State Listen -ErrorAction Stop|ForEach-Object{@{name=[string]$p[[int]$_.OwningProcess];address=[string]$_.LocalAddress;port=[int]$_.LocalPort;pid=[int]$_.OwningProcess;kind='listener';state='listening'}});
$s=@(Get-Service|Where-Object Status -eq Running|ForEach-Object{@{name=[string]$_.DisplayName;kind='service';state='running'}});
$c=Get-CimInstance Win32_Processor;
@{memoryTotal=[double]$o.TotalVisibleMemorySize*1024;memoryPercent=[math]::Round((1-$o.FreePhysicalMemory/$o.TotalVisibleMemorySize)*100,1);uptimeSeconds=[math]::Max(0,((Get-Date)-$o.LastBootUpTime).TotalSeconds);cpuPercent=($c|Measure-Object LoadPercentage -Average).Average;services=@($l)+@($s)}|ConvertTo-Json -Depth 4 -Compress'''))
            report.update(value)
        except Exception as error:
            report['warnings'].append('Windows 系统采集未完成：' + str(error)[:200])
    elif system in ('Linux', 'Darwin'):
        try:
            if system == 'Linux':
                mem = dict(re.findall(r'^(\w+):\s+(\d+)', Path('/proc/meminfo').read_text(), re.M))
                total = int(mem['MemTotal'])*1024
                available = int(mem.get('MemAvailable', mem.get('MemFree', '0')))*1024
                report.update(memoryTotal=total, memoryPercent=percent(total-available, total), uptimeSeconds=float(Path('/proc/uptime').read_text().split()[0]))
                def cpu():
                    values = [int(x) for x in Path('/proc/stat').read_text().splitlines()[0].split()[1:9]]
                    return sum(values), values[3]+values[4]
                a = cpu();time.sleep(.2);b = cpu()
                report['cpuPercent'] = percent((b[0]-a[0])-(b[1]-a[1]), b[0]-a[0])
                # getaddrinfo often only returns loopback on Linux.
                if shutil.which('ip'):
                    interfaces = json.loads(run(['ip', '-j', 'address', 'show']))
                    report['addresses'] = sorted({addr['local'] for interface in interfaces if interface.get('ifname') != 'lo' for addr in interface.get('addr_info', []) if addr.get('scope') in ('global', 'link')})[:32]
            else:
                total = int(run(['/usr/sbin/sysctl', '-n', 'hw.memsize']).strip())
                vm = run(['/usr/bin/vm_stat'])
                page_size = int(re.search(r'page size of (\d+)', vm).group(1))
                values = {key: int(value) for key, value in re.findall(r'^([^:]+):\s+(\d+)', vm, re.M)}
                available = (values.get('Pages free', 0)+values.get('Pages inactive', 0)+values.get('Pages speculative', 0))*page_size
                boot = int(re.search(r'sec = (\d+)', run(['/usr/sbin/sysctl', '-n', 'kern.boottime'])).group(1))
                report.update(memoryTotal=total, memoryPercent=percent(total-available, total), uptimeSeconds=max(0, time.time()-boot))
                top = run(['/usr/bin/top', '-l', '2', '-n', '0', '-s', '1'])
                matches = re.findall(r'CPU usage:.*?([\d.]+)% idle', top)
                if matches: report['cpuPercent'] = round(100-float(matches[-1]), 1)
                ips = run(['/sbin/ifconfig'])
                report['addresses'] = sorted({x for x in re.findall(r'inet (\d+\.\d+\.\d+\.\d+)', ips) if not x.startswith('127.')})[:32]
        except Exception as error:
            report['warnings'].append('系统指标采集未完成：' + str(error)[:200])
        try:
            if system == 'Linux' and shutil.which('ss'):
                lines = run(['ss', '-H', '-ltnp']).splitlines()
                for line in lines:
                    parts = line.split()
                    if len(parts) < 5: continue
                    address, port = parts[3].rsplit(':', 1)
                    name = re.search(r'\("([^\"]+)"', line)
                    pid = re.search(r'pid=(\d+)', line)
                    report['services'].append({'name': name.group(1) if name else '进程不可见', 'address': address.strip('[]'), 'port': int(port), 'pid': int(pid.group(1)) if pid else None, 'kind': 'listener', 'state': 'listening'})
            else:
                lsof = shutil.which('lsof') or '/usr/sbin/lsof'
                # lsof returns 1 when no accessible listeners exist.
                result = subprocess.run([lsof, '-nP', '-iTCP', '-sTCP:LISTEN', '-Fpcn'], capture_output=True, text=True, timeout=20)
                if result.returncode not in (0, 1): raise RuntimeError('lsof 不可用')
                pid, name = None, ''
                for line in result.stdout.splitlines():
                    if line.startswith('p'): pid = int(line[1:])
                    elif line.startswith('c'): name = line[1:]
                    elif line.startswith('n') and ':' in line:
                        address, port = line[1:].rsplit(':', 1)
                        if port.isdigit():report['services'].append({'name': name, 'address': address.strip('[]'), 'port': int(port), 'pid': pid, 'kind': 'listener', 'state': 'listening'})
        except Exception as error:
            report['warnings'].append('监听端口采集未完成：' + str(error)[:200])
        try:
            if system == 'Linux' and shutil.which('systemctl'):
                for line in run(['systemctl', 'list-units', '--type=service', '--state=running', '--no-legend', '--no-pager', '--plain']).splitlines():
                    parts = line.split()
                    if parts: report['services'].append({'name': parts[0], 'kind': 'service', 'state': 'running'})
            elif system == 'Darwin':
                for line in run(['/bin/launchctl', 'list']).splitlines()[1:]:
                    parts = line.split(None, 2)
                    if len(parts) == 3 and parts[0].isdigit():report['services'].append({'name': parts[2], 'pid': int(parts[0]), 'kind': 'service', 'state': 'running'})
        except Exception:
            report['warnings'].append('系统服务列表不可用，已保留可见端口')
    else:
        report['warnings'].append('此系统尚不支持服务采集')
    # Never include process command lines, environments or file contents.
    unique = {json.dumps(s, sort_keys=True): s for s in report['services']}
    report['services'] = list(unique.values())[:1000]
    return report


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs): return None


def load_config(path):
    if os.name != 'nt' and path.stat().st_mode & 0o077:
        raise ValueError('配置含主机令牌，请先执行 chmod 600 ' + str(path))
    config = json.loads(path.read_text(encoding='utf-8-sig'))
    parsed = urlsplit(config['url'])
    if parsed.scheme != 'https' and not (parsed.scheme == 'http' and parsed.hostname in ('localhost', '127.0.0.1')):
        raise ValueError('服务器地址必须使用 HTTPS')
    if not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ValueError('服务器地址格式不正确')
    if not isinstance(config.get('token'), str) or not config['token'].startswith('kh_'):
        raise ValueError('主机令牌格式不正确')
    return config


def send(config, report):
    request = Request(config['url'].rstrip('/')+'/api/hosts/report', data=json.dumps(report).encode(), headers={'Content-Type': 'application/json', 'Authorization': 'Bearer '+config['token']}, method='POST')
    with build_opener(NoRedirect()).open(request, timeout=30) as response:
        return json.loads(response.read(4096))


def install(source_config):
    config = load_config(source_config)
    directory = DEFAULT_DIR
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    target, script = directory/'config.json', directory/'kanban_host_agent.py'
    # Ensure configuration is private from the first byte on POSIX.
    descriptor = os.open(str(target), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.chmod(target, 0o600)
    with os.fdopen(descriptor, 'w') as stream:json.dump(config, stream)
    if Path(__file__).resolve() != script.resolve():shutil.copyfile(__file__, script)
    args = [sys.executable, str(script), '--config', str(target)]
    system = platform.system()
    if system == 'Darwin':
        import plistlib
        path = Path.home()/'Library/LaunchAgents/com.kanban.host-agent.plist'
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open('wb') as stream:plistlib.dump({'Label': 'com.kanban.host-agent', 'ProgramArguments': args, 'RunAtLoad': True, 'KeepAlive': True, 'StandardOutPath': str(directory/'agent.log'), 'StandardErrorPath': str(directory/'agent.log'), 'ThrottleInterval': 60}, stream)
        domain = 'gui/'+str(os.getuid())
        subprocess.run(['launchctl', 'bootout', domain, str(path)], capture_output=True)
        run(['launchctl', 'bootstrap', domain, str(path)])
    elif system == 'Linux':
        import shlex
        root = os.geteuid() == 0
        unit = Path('/etc/systemd/system/kanban-host-agent.service') if root else Path.home()/'.config/systemd/user/kanban-host-agent.service'
        unit.parent.mkdir(parents=True, exist_ok=True)
        # systemd quoting differs from shell quoting; quote each literal argument.
        quote = lambda value: '"'+value.replace('\\', '\\\\').replace('"', '\\"').replace('%', '%%')+'"'
        unit.write_text('[Unit]\nDescription=Kanban host telemetry\nAfter=network-online.target\n[Service]\nExecStart='+' '.join(quote(x) for x in args)+'\nRestart=always\nRestartSec=60\nUMask=0077\nNoNewPrivileges=true\n[Install]\nWantedBy='+('multi-user.target' if root else 'default.target')+'\n')
        ctl = ['systemctl']+([] if root else ['--user'])
        run(ctl+['daemon-reload']);run(ctl+['enable', '--now', 'kanban-host-agent.service'])
        if not root: print('用户服务已启动；如需退出登录后继续运行，请管理员启用 loginctl enable-linger。')
    elif system == 'Windows':
        # Store secrets only under the current user's profile, then restrict their ACL.
        identity = run(['whoami']).strip()
        run(['icacls', str(target), '/inheritance:r', '/grant:r', identity+':F'])
        command = subprocess.list2cmdline(args)
        run(['schtasks', '/Create', '/TN', 'KanbanHostAgent', '/SC', 'MINUTE', '/MO', '1', '/TR', command+' --once', '/F'])
        run(['schtasks', '/Run', '/TN', 'KanbanHostAgent'])
    else:
        raise ValueError('暂不支持此系统自动启动，请直接运行采集程序')
    print('已安装，每60秒上报一次。配置：'+str(target))


def main():
    parser = argparse.ArgumentParser(description='看板主机采集程序')
    parser.add_argument('--config', type=Path, default=DEFAULT_DIR/'config.json')
    parser.add_argument('--once', action='store_true')
    parser.add_argument('--install', action='store_true')
    parser.add_argument('--inspect', action='store_true', help='仅输出本机采集结果，不上传')
    args = parser.parse_args()
    if args.inspect:
        print(json.dumps(collect(), ensure_ascii=False, indent=2));return
    if args.install:
        install(args.config.expanduser());return
    config = load_config(args.config.expanduser())
    failures = 0
    while True:
        try:
            send(config, collect());failures = 0
            print(datetime.datetime.now().isoformat(timespec='seconds')+' 上报成功', flush=True)
        except HTTPError as error:
            print('上报失败：HTTP '+str(error.code), file=sys.stderr, flush=True)
            if error.code in (401, 403):
                raise ValueError('令牌已停用，请重新接入主机')
            failures += 1
            if args.once: raise
        except Exception as error:
            print('采集或上报失败：'+str(error), file=sys.stderr, flush=True)
            failures += 1
            if args.once: raise
        if args.once:return
        time.sleep(min(300, 60*2**min(failures, 2)))


if __name__ == '__main__':
    try:main()
    except KeyboardInterrupt:pass
    except Exception as error:
        print(str(error), file=sys.stderr);sys.exit(1)
