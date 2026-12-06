const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

async function verifyPublished(tag, query = (name, version) =>
  execFileSync('npm', ['view', `${name}@${version}`, 'version', '--json'], {
    encoding: 'utf8', timeout: 30000,
  }).trim().replace(/^"|"$/g, ''), pause = delay) {
  const version = tag.replace(/^v/, '');
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      if (await query('homebridge-valor-fireplace', version) === version) return;
    } catch {
      // The registry can briefly return 404 while the new version propagates.
    }
    if (attempt < 5) await pause(10000);
  }
  throw new Error(`Published version ${version} is not available after 6 checks`);
}

module.exports = { verifyPublished };
if (require.main === module) {
  verifyPublished(process.env.GITHUB_REF_NAME).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
