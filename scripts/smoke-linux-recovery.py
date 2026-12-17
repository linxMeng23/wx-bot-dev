import http.server, json, os, pathlib, signal, socket, subprocess, sys, tempfile, threading, time

bin_path = pathlib.Path(sys.argv[1]).resolve()
systemd = '--systemd' in sys.argv[2:]
if systemd and not (
    os.environ.get('GITHUB_ACTIONS') == 'true'
    and os.environ.get('RUNNER_ENVIRONMENT') == 'github-hosted'
    and pathlib.Path('/run/systemd/system').is_dir()
):
    raise SystemExit('systemd mode is only for a disposable GitHub-hosted Linux runner')
mode = 'combined-faults'
with tempfile.TemporaryDirectory(prefix='wx-offline-smoke-') as temp:
    root=pathlib.Path(temp); home=root/'home'; home.mkdir(); binding=root/'state'/'qa';binding.mkdir(parents=True)
    s=socket.socket();s.bind(('127.0.0.1',0)); api_port=s.getsockname()[1];s.close()
    cursors=[]; sends=[]; response_mode='normal'; allow_response=threading.Event()
    class Stub(http.server.BaseHTTPRequestHandler):
        def log_message(self,*args): pass
        def do_POST(self):
            payload=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            if self.path.endswith('/getupdates'):
                cur=payload.get('get_updates_buf');cursors.append(cur)
                if not allow_response.wait(5): return
                time.sleep(.04)
                if response_mode=='timeout': time.sleep(14)
                if response_mode=='expired': out={'ret':-14}
                elif response_mode=='failed': out={'ret':-1}
                else:
                    out={'longpolling_timeout_ms':1,'get_updates_buf':'qa-cursor-A','msgs':[{'message_id':71,'create_time_ms':1760000000000,'from_user_id':'wxid_qa','context_token':'ctx-stub','item_list':[{'type':1,'text_item':{'text':'fixture-no-external'}}]}]}
            elif self.path.endswith('/sendmessage'):
                sends.append(payload);out={'ret':0}
            else: self.send_error(404);return
            raw=json.dumps(out).encode();self.send_response(200);self.send_header('Content-Length',str(len(raw)));self.end_headers()
            try:self.wfile.write(raw)
            except (BrokenPipeError,ConnectionResetError):pass
    stub=http.server.ThreadingHTTPServer(('127.0.0.1',0),Stub);th=threading.Thread(target=stub.serve_forever,daemon=True);th.start()
    config=root/'qa.json'; config.write_text(json.dumps({'state_dir':str(binding.parent),'media_dir':str(root/'media'),'local_api':{'listen':f'127.0.0.1:{api_port}','token':''},'bindings':[{'name':'qa','delivery':'pull'}]}))
    (binding/'session.json').write_text(json.dumps({'bot_token':'synthetic','base_url':f'http://127.0.0.1:{stub.server_port}','ilink_user_id':'wxid_qa','ilink_bot_id':'stub-bot','created_at':'2000-01-01T00:00:00Z'}))
    env={k:v for k,v in os.environ.items() if k.lower() not in ('http_proxy','https_proxy','all_proxy','no_proxy')};env['HOME']=str(home)
    args=[str(bin_path),'--config',str(config)]
    def call(*cmd,ok=True):
        p=subprocess.run([*args,*cmd],env=env,timeout=7,capture_output=True,text=True)
        if ok and p.returncode: raise RuntimeError((cmd,p.returncode,p.stdout,p.stderr))
        return p
    def until(fn,name,sec=7):
        end=time.monotonic()+sec
        while time.monotonic()<end:
            if fn(): return
            time.sleep(.04)
        raise RuntimeError('timeout '+name)
    processes=[]
    def start():
        log=(root/f'run-{len(processes)}.log').open('w')
        p=subprocess.Popen([*args,'run'],env=env,stdout=log,stderr=log);log.close();processes.append(p);return p
    unit = f'wx-bot-ci-{os.getpid()}.service'
    def svc(*cmd, must=True):
        return subprocess.run(['sudo', '-n', 'systemctl', *cmd, unit], check=must, timeout=10, capture_output=True, text=True)
    def pid():
        p = subprocess.run(['systemctl', 'show', unit, '--property=MainPID', '--value'], check=True, timeout=5, capture_output=True, text=True)
        return int(p.stdout.strip() or 0)
    def start_managed():
        subprocess.run(['sudo','-n','systemd-run', '--quiet', '--collect', f'--unit={unit}',
            f'--uid={os.getuid()}', f'--setenv=HOME={home}',
            '--property=Restart=always', '--property=RestartSec=1', *args, 'run'],
            check=True, timeout=12)
        until(lambda: pid() > 0, 'systemd assigned MainPID')
        return pid()
    def count():return int(call('inbox','count').stdout)
    def supervisor_result(code,text):
        result=call('health','--recovery-check',ok=False)
        assert (result.returncode,result.stdout.strip())==(code,text),(result.returncode,result.stdout,result.stderr)

    def stop(p,sig='KILL'):
        if p.poll() is None:
            p.terminate() if sig=='TERM' else p.kill()
        return p.wait(timeout=6)
    try:
        p=start_managed() if systemd else start();until(lambda:len(cursors)>0,'pre-success poll reached');h=call('health','--grace','0',ok=False)
        print('pre-success baseline health:',h.returncode,h.stdout.strip())
        if mode!='baseline': supervisor_result(3,'starting')
        if mode=='combined-faults':
            tokens=binding/'context_tokens.json'; tokens.mkdir()
        allow_response.set()
        if mode=='combined-faults':
            def current_is_failing():
                q=call('health','--recovery-check',ok=False)
                return (q.returncode,q.stdout.strip())==(3,'failing')
            until(current_is_failing,'failed token write reported')
            assert count()==0 and not (binding/'cursor').exists()
            cursor=binding/'cursor';cursor.mkdir()
            tokens.rmdir()
        until(lambda:count()==1,'pending row')
        if mode=='combined-faults':
            until(current_is_failing,'failed cursor write reported')
            assert cursor.is_dir() and json.loads(tokens.read_text())['wxid_qa']=='ctx-stub'
            cursor.rmdir()
        until(lambda:(binding/'cursor').is_file() and (binding/'cursor').read_text()=='qa-cursor-A','cursor durable')
        if mode!='baseline': supervisor_result(0,'ready')
        lease=json.loads(call('inbox','pull','--lease','1s').stdout)['events']; assert len(lease)==1 and lease[0]['text']=='fixture-no-external',lease
        assert count()==0
        n=len(cursors)
        if systemd:
            os.kill(p, signal.SIGKILL)
            until(lambda: pid() not in (0,p), 'systemd restarted crashed process')
        else:
            stop(p)
            supervisor_result(5,'not_running')
            p=start()
        until(lambda:'qa-cursor-A' in cursors[n:],'resume existing cursor after SIGKILL')
        until(lambda:count()==1,'lease expiry redelivery')
        lease2=json.loads(call('inbox','pull','--lease','1s').stdout)['events'];assert len(lease2)==1 and lease2[0]['event_id']==lease[0]['event_id'],lease2
        assert json.loads(call('inbox','ack',lease2[0]['event_id']).stdout)['acked']==1
        assert call('send','--binding','qa','--to','wxid_qa','--text','stub only').returncode==0; assert len(sends)==1,sends
        time.sleep(.18);assert count()==0
        if mode=='combined-timeout':
            response_mode='timeout'
            def reported_poll_timeout():
                try:
                    state=json.loads((binding/'health.json').read_text())
                    return 'poll timeout' in state.get('last_error','')
                except (FileNotFoundError,json.JSONDecodeError):return False
            until(reported_poll_timeout,'client-side timeout unhealthy',15)
            supervisor_result(3,'failing')
            response_mode='normal'
            until(lambda:call('health','--recovery-check',ok=False).returncode==0,'ready after resumed stub',15)
            print('PASS: client-side long-poll timeout is not readiness; successful poll restores readiness')
        response_mode='expired';until(lambda:(binding/'expired').exists(),'expiration recorded')
        h=call('health','--liveness',ok=False);assert h.returncode==0,h.stderr
        h=call('health','--grace','0',ok=False);assert h.returncode==1,(h.stdout,h.stderr)
        if mode!='baseline': supervisor_result(6,'login_expired')
        if systemd:
            svc('stop')
            svc('try-restart', must=False)
            time.sleep(1.5)
            assert svc('is-active', must=False).returncode != 0, 'an intentionally stopped unit must remain stopped'
            print('PASS: systemd starts one scoped unit, automatically recovers after SIGKILL with local state retained, and preserves manual stop')
        else:
            stop(p,'TERM')
        print('PASS: simulated first poll, write faults, cursor restore, one lease redelivery, ACK, mock reply and expiry')
    finally:
        if systemd:
            svc('stop', must=False)
        for p in processes:stop(p)
        stub.shutdown();stub.server_close()
