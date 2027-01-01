// Loaded only in test subprocesses. No sockets or real accounts are used.
import { HttpClient } from '../../lib/http.mjs';
import { Readable } from 'node:stream';

const base = 'https://school.invalid/site';
const file = (id) => ({
  type: 'file', filename: 'notes.txt', filepath: '/Unit 1/', filesize: 1, timemodified: 1700000000,
  fileurl: base + '/webservice/pluginfile.php/' + id + '/notes.txt?token=marker',
});
const assignment = { name: 'Lab', id: 8, cmid: 5, introattachments: [file(3)], grade: 5 };
const link = base + '/view.php?id=1&token=marker';
HttpClient.prototype.request = async function (url, opts) {
  const params = new URLSearchParams(opts.body);
  const json = (data) => ({ status: 200, body: Buffer.from(JSON.stringify(data)) });
  if (url === '/login/token.php') {
    return json({ token: params.get('username') });
  }
  if (opts.stream) {
    if (new URL(url).searchParams.get('token') !== 'alice') throw new Error('Invalid test token');
    if (url.includes('/3/')) throw new Error('Unavailable ' + link);
    return { status: 200, headers: {}, body: Readable.from([Buffer.from('x')]) };
  }
  const who = params.get('wstoken');
  switch (params.get('wsfunction')) {
    case 'core_webservice_get_site_info':
      if (who === 'bad') throw new Error('Offline');
      return json({ userid: 1, fullname: who });
    case 'core_enrol_get_users_courses': return json([{ id: 7, fullname: 'Course' }]);
    case 'core_course_get_contents':
      return json([{ section: 1, name: 'S', summary: link, modules: [1, 2].map((id) =>
        ({ id, name: 'M', modname: 'resource', contents: [file(id)] })) }]);
    case 'core_course_get_course_module':
      return json({ cm: { id: 5, modname: 'assign', course: 7, instance: 8, url: link } });
    case 'mod_assign_get_assignments': return json({ courses: [{ assignments: [assignment] }] });
    case 'mod_assign_get_submission_status': return json({ feedback: link, lastattempt: { graded: true } });
    default: throw new Error('Unexpected request');
  }
};
