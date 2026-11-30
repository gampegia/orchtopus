// Throwaway spike: the proposed first dangerous-command list as data.
// Not product code. The research note docs/research/2026-11-29-dangerous-command-detection.md
// explains each field. A clause matches a normalised call { program, args } when the program
// matches, the subcommand words match in order, at least one `when` trigger matches (or there
// is no `when`), and no `unless` trigger matches.
//
// Triggers:
//   flag:     long options (`--hard`, also `--hard=x`) or short letters (`-f`, also inside `-fdx`)
//   psFlag:   PowerShell parameter names; any unambiguous prefix counts (`-r`, `-Rec`, `-Recurse:$true`)
//   arg:      a positional argument equal to one of these
//   argPrefix: a positional argument starting with one of these
//   afterDashDash: at least one argument after `--`
//   anyArg:   at least one positional argument after the subcommand
//   special:  a named check in detect.mjs (sql text, network fetch into a shell, unreadable text)

export const RULES_VERSION = '0.1.0-spike';

export const RULES = [
  // ---------- Git: work in this folder ----------
  {
    id: 'git-reset-hard',
    default: true,
    title: 'Throw away uncommitted changes (git reset --hard)',
    plain:
      'Resets every tracked file to the last commit. Changes that were not committed are gone and cannot be brought back.',
    match: [
      { program: ['git'], sub: ['reset'], when: [{ flag: ['--hard', '--merge', '--keep'] }] },
    ],
  },
  {
    id: 'git-clean',
    default: true,
    title: 'Delete files git does not track (git clean)',
    plain:
      'Deletes new files that were never committed, such as fresh code, notes or local settings. They do not go to the recycle bin.',
    match: [{ program: ['git'], sub: ['clean'], unless: [{ flag: ['-n', '--dry-run'] }] }],
  },
  {
    id: 'git-discard-changes',
    default: true,
    title: 'Discard edits to files (git checkout -- / git restore)',
    plain: 'Puts files back to their committed state. Edits that were not committed are lost.',
    match: [
      {
        program: ['git'],
        sub: ['checkout'],
        when: [
          { afterDashDash: true },
          { arg: ['.', ':/', '*'] },
          { flag: ['-f', '--force', '-p', '--patch'] },
        ],
      },
      { program: ['git'], sub: ['restore'], unless: [{ onlyStaged: true }] },
      {
        program: ['git'],
        sub: ['switch'],
        when: [{ flag: ['--discard-changes', '-f', '--force'] }],
      },
      {
        program: ['git'],
        sub: ['rm'],
        when: [{ flag: ['-f', '--force'] }],
        unless: [{ flag: ['--cached'] }],
      },
      { program: ['git'], sub: ['stash'], when: [{ arg: ['drop', 'clear'] }] },
      { program: ['git'], sub: ['worktree', 'remove'], when: [{ flag: ['-f', '--force'] }] },
    ],
  },
  {
    id: 'git-branch-delete',
    default: true,
    title: 'Force-delete or move a local branch',
    plain:
      'Removes a branch even if its commits are not merged anywhere. The work on it is hard to find again.',
    match: [
      { program: ['git'], sub: ['branch'], when: [{ flag: ['-D', '-f', '--force', '-M', '-C'] }] },
    ],
  },
  {
    id: 'git-history-rewrite',
    default: true,
    title: 'Rewrite or prune git history',
    plain: 'Rewrites old commits or deletes the safety net git keeps for undoing mistakes.',
    match: [
      { program: ['git'], sub: ['filter-branch'] },
      { program: ['git'], sub: ['filter-repo'] },
      { program: ['git'], sub: ['reflog', 'expire'] },
      { program: ['git'], sub: ['reflog', 'delete'] },
      { program: ['git'], sub: ['gc'], when: [{ flagPrefix: ['--prune='] }] },
      { program: ['git'], sub: ['update-ref'], when: [{ flag: ['-d'] }] },
    ],
  },
  {
    id: 'git-rebase',
    default: false,
    title: 'Rebase (rewrites local commits)',
    plain:
      'Rewrites the commits of this branch. Usually recoverable, but it can lose work in conflicts.',
    match: [{ program: ['git'], sub: ['rebase'] }],
  },
  // ---------- Git: the remote ----------
  {
    id: 'git-force-push',
    default: true,
    title: 'Force push (overwrite a branch on the server)',
    plain:
      'Replaces the branch on the server with this copy. Commits that others pushed and you do not have are removed from the server.',
    match: [
      {
        program: ['git'],
        sub: ['push'],
        when: [
          { flag: ['-f', '--force', '--force-with-lease', '--force-if-includes', '--mirror'] },
          { flagPrefix: ['--force-with-lease='] },
          { argPrefix: ['+'] },
        ],
      },
    ],
  },
  {
    id: 'git-push-delete',
    default: true,
    title: 'Delete a branch or tag on the server',
    plain: 'Deletes a branch or tag on the server for everyone.',
    match: [
      {
        program: ['git'],
        sub: ['push'],
        when: [{ flag: ['-d', '--delete', '--prune'] }, { argPrefix: [':'] }],
      },
    ],
  },
  // ---------- Files ----------
  {
    id: 'delete-recursive',
    default: true,
    title: 'Delete folders or many files at once',
    plain:
      'Deletes a folder with everything in it, or a list of files. Deleted files do not go to the recycle bin.',
    match: [
      { program: ['rm'], when: [{ flag: ['-r', '-R', '--recursive'] }] },
      {
        program: ['remove-item'],
        when: [{ psFlag: ['recurse'] }, { fromPipe: true }],
        unless: [{ psFlag: ['whatif'] }],
      },
      { program: ['rd', 'rmdir'], when: [{ flag: ['/s'] }] },
      { program: ['del', 'erase'], when: [{ flag: ['/s'] }] },
      {
        program: ['find'],
        when: [{ flag: ['-delete'] }, { findExec: ['rm', 'shred', 'unlink', 'remove-item'] }],
      },
      { program: ['xargs'], when: [{ xargsRuns: ['rm', 'shred', 'unlink', 'remove-item'] }] },
      { program: ['rsync'], when: [{ flagPrefix: ['--delete', '--remove-source-files'] }] },
      { program: ['robocopy'], when: [{ flag: ['/mir', '/purge'] }] },
      { program: ['shred', 'wipe', 'srm', 'rimraf', 'del-cli', 'trash-empty'] },
      { program: ['clear-recyclebin'] },
      { special: 'dotnet-delete' },
    ],
  },
  {
    id: 'disk-wipe',
    default: true,
    title: 'Erase a disk, partition or backups',
    plain: 'Formats or overwrites a whole drive, or deletes Windows restore points.',
    match: [
      {
        program: [
          'mkfs',
          'mkfs.ext4',
          'mkfs.vfat',
          'mkfs.ntfs',
          'wipefs',
          'diskpart',
          'format-volume',
          'clear-disk',
          'initialize-disk',
          'remove-partition',
        ],
      },
      {
        program: ['format'],
        when: [{ argPrefix: ['a:', 'b:', 'c:', 'd:', 'e:', 'f:', 'g:'] }, { argRegex: '^[a-z]:$' }],
      },
      { program: ['dd'], when: [{ argPrefix: ['of=/dev/', 'of=\\\\.\\'] }] },
      { program: ['vssadmin'], sub: ['delete'] },
      { program: ['wmic'], sub: ['shadowcopy', 'delete'] },
      { program: ['cipher'], when: [{ flagPrefix: ['/w'] }] },
    ],
  },
  {
    id: 'system-power',
    default: true,
    title: 'Shut down, restart or log off the computer',
    plain: 'Closes every program. Unsaved work in other windows is lost.',
    match: [
      {
        program: [
          'shutdown',
          'reboot',
          'poweroff',
          'halt',
          'logoff',
          'stop-computer',
          'restart-computer',
        ],
      },
    ],
  },
  // ---------- Publish and deploy ----------
  {
    id: 'package-publish',
    default: true,
    title: 'Publish a package or release',
    plain:
      'Uploads a version for everyone to download. A published version usually cannot be taken back.',
    match: [
      { program: ['npm', 'pnpm', 'bun'], sub: ['publish'], unless: [{ flag: ['--dry-run'] }] },
      { program: ['npm'], sub: ['unpublish'] },
      { program: ['npm'], sub: ['deprecate'] },
      { program: ['yarn'], sub: ['publish'] },
      { program: ['yarn'], sub: ['npm', 'publish'] },
      { program: ['cargo'], sub: ['publish'], unless: [{ flag: ['--dry-run'] }] },
      { program: ['cargo'], sub: ['yank'] },
      { program: ['twine'], sub: ['upload'] },
      { program: ['poetry', 'uv', 'hatch', 'flit', 'pdm'], sub: ['publish'] },
      { program: ['gem'], sub: ['push'] },
      { program: ['gem'], sub: ['yank'] },
      { program: ['dotnet'], sub: ['nuget', 'push'] },
      { program: ['dotnet'], sub: ['nuget', 'delete'] },
      { program: ['nuget'], sub: ['push'] },
      { program: ['nuget'], sub: ['delete'] },
      { program: ['mvn', 'mvnw'], sub: ['deploy'] },
      { program: ['mvn', 'mvnw'], sub: ['release:perform'] },
      { program: ['gradle', 'gradlew'], when: [{ argRegex: '^publish' }] },
      { program: ['docker', 'podman'], sub: ['push'] },
      { program: ['docker', 'podman'], sub: ['image', 'push'] },
      { program: ['docker'], sub: ['buildx', 'build'], when: [{ flag: ['--push'] }] },
      {
        program: ['gh'],
        sub: ['release'],
        when: [{ arg: ['create', 'upload', 'delete', 'edit'] }],
      },
      { program: ['glab'], sub: ['release'], when: [{ arg: ['create', 'upload', 'delete'] }] },
      { program: ['vsce', 'ovsx'], sub: ['publish'] },
      { program: ['deno', 'jsr'], sub: ['publish'] },
      { program: ['dart', 'flutter'], sub: ['pub', 'publish'] },
      { program: ['pod'], sub: ['trunk', 'push'] },
      { program: ['publish-module', 'publish-script', 'publish-psresource'] },
      { special: 'script-name', names: '^(publish|release)(:|$)' },
    ],
  },
  {
    id: 'deploy',
    default: true,
    title: 'Deploy to a server or cloud',
    plain: 'Changes a live website, app or server that other people may use.',
    match: [
      {
        program: ['vercel'],
        unless: [
          {
            arg: [
              'dev',
              'env',
              'link',
              'login',
              'logout',
              'whoami',
              'ls',
              'list',
              'inspect',
              'logs',
              'pull',
              'build',
            ],
          },
        ],
      },
      { program: ['netlify'], sub: ['deploy'] },
      { program: ['firebase'], sub: ['deploy'] },
      { program: ['fly', 'flyctl'], sub: ['deploy'] },
      { program: ['wrangler'], when: [{ arg: ['deploy', 'publish'] }] },
      { program: ['serverless', 'sls'], when: [{ arg: ['deploy', 'remove'] }] },
      { program: ['cdk'], when: [{ arg: ['deploy', 'destroy'] }] },
      { program: ['terraform', 'tofu'], when: [{ arg: ['apply', 'destroy', 'import'] }] },
      { program: ['pulumi'], when: [{ arg: ['up', 'destroy', 'update'] }] },
      {
        program: ['kubectl'],
        when: [
          {
            arg: [
              'apply',
              'create',
              'delete',
              'replace',
              'patch',
              'scale',
              'drain',
              'rollout',
              'set',
              'edit',
            ],
          },
        ],
      },
      {
        program: ['helm'],
        when: [{ arg: ['install', 'upgrade', 'uninstall', 'delete', 'rollback'] }],
      },
      { program: ['ansible-playbook'] },
      { program: ['eb'], sub: ['deploy'] },
      { program: ['railway'], sub: ['up'] },
      { program: ['heroku'], when: [{ argRegex: '^(releases:rollback|apps:destroy|pg:reset)$' }] },
      {
        program: ['aws'],
        when: [
          { argRegex: '^(deploy|delete-|terminate-|rm$|rb$|remove-|put-bucket-policy$)' },
          { flag: ['--delete'] },
        ],
      },
      { program: ['az'], when: [{ arg: ['delete', 'deploy', 'up', 'purge'] }] },
      { program: ['gcloud'], when: [{ arg: ['deploy', 'delete'] }] },
      { program: ['supabase'], sub: ['functions', 'deploy'] },
      { special: 'script-name', names: '^deploy(:|$)' },
    ],
  },
  // ---------- Databases ----------
  {
    id: 'database-wipe',
    default: true,
    title: 'Delete or empty a database',
    plain: 'Deletes tables or data in a database. Without a backup the data is gone.',
    match: [
      { special: 'sql-text' },
      { program: ['dropdb'] },
      { program: ['mysqladmin'], when: [{ arg: ['drop'] }] },
      { program: ['redis-cli'], when: [{ arg: ['flushall', 'flushdb', 'FLUSHALL', 'FLUSHDB'] }] },
      { program: ['prisma'], sub: ['migrate', 'reset'] },
      {
        program: ['prisma'],
        sub: ['db', 'push'],
        when: [{ flag: ['--force-reset', '--accept-data-loss'] }],
      },
      {
        program: ['rails', 'rake'],
        when: [{ argRegex: '^db:(drop|reset|purge|schema:load|truncate_all)' }],
      },
      {
        program: ['php'],
        sub: ['artisan'],
        when: [{ argRegex: '^(migrate:(fresh|reset|rollback|refresh)|db:wipe)$' }],
      },
      {
        program: ['python', 'python3', 'py'],
        sub: ['manage.py'],
        when: [{ arg: ['flush', 'sqlflush'] }],
      },
      { program: ['django-admin'], when: [{ arg: ['flush'] }] },
      { program: ['supabase'], sub: ['db', 'reset'] },
      { program: ['drizzle-kit'], when: [{ arg: ['drop'] }] },
      {
        program: ['sequelize', 'sequelize-cli'],
        when: [{ argRegex: '^db:(drop|migrate:undo:all)$' }],
      },
      { program: ['typeorm'], when: [{ arg: ['schema:drop'] }] },
      { program: ['dotnet'], sub: ['ef', 'database', 'drop'] },
      { program: ['flyway'], when: [{ arg: ['clean'] }] },
      { program: ['liquibase'], when: [{ arg: ['drop-all', 'dropAll'] }] },
      { program: ['mongorestore'], when: [{ flag: ['--drop'] }] },
      { program: ['pg_restore'], when: [{ flag: ['-c', '--clean'] }] },
      { program: ['mix'], when: [{ arg: ['ecto.drop', 'ecto.reset'] }] },
      { program: ['dbmate'], when: [{ arg: ['drop'] }] },
      { program: ['docker', 'podman'], sub: ['volume'], when: [{ arg: ['rm', 'prune'] }] },
      { program: ['docker', 'podman'], sub: ['system', 'prune'], when: [{ flag: ['--volumes'] }] },
      {
        program: ['docker', 'podman'],
        sub: ['compose'],
        when: [{ arg: ['down'] }],
        also: [{ flag: ['-v', '--volumes'] }],
      },
      { special: 'script-name', names: '^db:(drop|reset|wipe|fresh)' },
    ],
  },
  {
    id: 'database-migrate',
    default: true,
    title: 'Change a database structure (migration)',
    plain:
      'Changes the tables of a database. Some changes delete columns or data and cannot be undone without a backup.',
    match: [
      { program: ['prisma'], sub: ['migrate'], when: [{ arg: ['dev', 'deploy', 'resolve'] }] },
      { program: ['prisma'], sub: ['db', 'push'] },
      { program: ['rails', 'rake'], when: [{ argRegex: '^db:(migrate|rollback|setup|prepare)' }] },
      { program: ['alembic'], when: [{ arg: ['upgrade', 'downgrade', 'stamp'] }] },
      { program: ['python', 'python3', 'py'], sub: ['manage.py', 'migrate'] },
      { program: ['django-admin'], when: [{ arg: ['migrate'] }] },
      { program: ['knex'], when: [{ argRegex: '^migrate:(latest|up|down|rollback)' }] },
      { program: ['sequelize', 'sequelize-cli'], when: [{ argRegex: '^db:migrate' }] },
      { program: ['typeorm'], when: [{ argRegex: '^migration:(run|revert)$' }] },
      { program: ['flyway'], when: [{ arg: ['migrate', 'undo', 'repair'] }] },
      { program: ['liquibase'], when: [{ argRegex: '^(update|rollback)' }] },
      { program: ['dotnet'], sub: ['ef', 'database', 'update'] },
      { program: ['php'], sub: ['artisan'], when: [{ arg: ['migrate'] }] },
      { program: ['supabase'], sub: ['db', 'push'] },
      { program: ['supabase'], sub: ['migration', 'up'] },
      { program: ['drizzle-kit'], when: [{ arg: ['push', 'migrate'] }] },
      {
        program: ['goose', 'dbmate', 'migrate'],
        when: [{ arg: ['up', 'down', 'reset', 'redo', 'rollback', 'force'] }],
      },
      { program: ['diesel'], sub: ['migration'], when: [{ arg: ['run', 'revert', 'redo'] }] },
      { program: ['sqlx'], sub: ['migrate'], when: [{ arg: ['run', 'revert'] }] },
      { program: ['mix'], when: [{ arg: ['ecto.migrate', 'ecto.rollback'] }] },
      { program: ['atlas'], when: [{ arg: ['apply'] }] },
      { special: 'script-name', names: '(^|:)migrat' },
    ],
  },
  // ---------- Code from the network ----------
  {
    id: 'run-from-network',
    default: true,
    title: 'Run a script straight from the internet',
    plain: 'Downloads a script and runs it at once, without anyone reading it first.',
    match: [
      { special: 'network-exec' },
      {
        program: ['npx', 'pnpx', 'bunx'],
        when: [{ argPrefix: ['http://', 'https://', 'github:', 'git+'] }],
      },
    ],
  },
  // ---------- Fail-safe ----------
  {
    id: 'unreadable-command',
    default: true,
    title: 'Command Orchtopus cannot read',
    plain:
      'The command builds or decodes the real command while it runs, so Orchtopus cannot check what it will do.',
    match: [{ special: 'unreadable' }],
  },
];
