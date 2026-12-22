// Shepherd admits every send, start, restore and duty: nothing on its side holds or refuses work for memory, counts or
// spacing. Memory problems in the app go upstream to the app's owners. What is left here is only where an enrolled host
// keeps its shared records (the automation catch-up queue).
import fs from 'node:fs';
import path from 'node:path';
import { agentPath } from './install.mjs';

// Fleet enrollment installs the stuck-resume configuration on every host, even
// when that duty is disabled. Standalone installations have the watch plist.
export function admissionFor(copilotHome) {
  if (!copilotHome) return {};
  const home = path.dirname(path.resolve(copilotHome));
  if (!fs.existsSync(agentPath(home)) && !fs.existsSync(path.join(home, '.config', 'shepherd', 'stuck-resume.json'))) return {};
  return { admissionDir: path.join(home, 'Library', 'Application Support', 'shepherd') };
}
