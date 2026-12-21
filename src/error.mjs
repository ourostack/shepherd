export const APP_DOWN = "leave the GitHub Copilot app down: it is held down on purpose (housesitter's app hold, housesitter#1352), because opening it restores every saved session at once. Try again once the hold is lifted";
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
