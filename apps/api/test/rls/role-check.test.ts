// M0 test 8: roleCheck() accepts app_runtime and rejects app_owner.
import { afterAll, describe, expect, it } from 'vitest';
import { assertRuntimeRoleSafe, roleCheck } from '../../src/db/roleCheck.js';
import { ownerPool, runtimePool } from '../helpers/db.js';

const runtime = runtimePool(1);
const owner = ownerPool(1);
afterAll(async () => {
  await runtime.end();
  await owner.end();
});

describe('roleCheck', () => {
  it('passes for app_runtime', async () => {
    const result = await roleCheck(runtime);
    expect(result).toEqual({ ok: true, role: 'app_runtime', problems: [] });
    await expect(assertRuntimeRoleSafe(runtime)).resolves.toBeUndefined();
  });

  it('fails for app_owner', async () => {
    const result = await roleCheck(owner);
    expect(result.ok).toBe(false);
    expect(result.role).toBe('app_owner');
    expect(result.problems).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^role is a member of: app_auth, app_maint$/),
        expect.stringMatching(/^role owns the database$/),
        expect.stringMatching(/^role owns relations: .*public\.users/),
        expect.stringMatching(/^role can create objects in schema public$/),
      ]),
    );
    await expect(assertRuntimeRoleSafe(owner)).rejects.toThrow(/Refusing to start/);
  });
});
