export const APP_DOWN = 'check the connection with shepherd sessions when the app is available';
// A failure that says what probably happened and what to do: `<problem>. Fix: <fix>.`
export class ShepherdError extends Error {
  constructor({ code, problem, fix }) {
    const p = String(problem).split('. Fix: ')[0].replace(/\.$/, '');
    const f = String(fix).replace(/\.$/, '');
    super(`${p}. Fix: ${f}.`);
    this.name = 'ShepherdError';
    this.code = code;
    this.problem = p;
    this.fix = f;
  }
}

export class SidebarTimeout extends ShepherdError {
  constructor() {
    super({ code: 'sidebar-unlisted', problem: 'the GitHub Copilot app is running but did not list its sessions in time', fix: 'retry the lookup with shepherd sessions' });
  }
}
