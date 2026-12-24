import * as assert from 'assert';
import { z } from 'zod';

import { jsonList, listOf } from '../../v1/schema';

suite('v1 schemas', () => {
	test('a list keeps the items that fit', () => {
		const list = listOf(z.object({ a: z.number() }));
		assert.deepStrictEqual(list.parse([{ a: 1, later: true }, { a: 'x' }, null, { a: 2 }]), [{ a: 1 }, { a: 2 }]);
		assert.ok(!list.safeParse({ a: 1 }).success);
	});

	test('a list heph printed, whole or cut short', () => {
		assert.deepStrictEqual(jsonList('[{"a":1},{"a":2}]'), [{ a: 1 }, { a: 2 }]);
		assert.deepStrictEqual(jsonList('[\n{"a":1},\n{"a":2}'), [{ a: 1 }, { a: 2 }]);
		assert.deepStrictEqual(jsonList('[\n{"a":1},\n{"a":'), [{ a: 1 }], 'a torn last item');
		for (const none of ['', '[', 'null', '{"a":1}', 'oops']) {
			assert.deepStrictEqual(jsonList(none), [], none);
		}
	});
});
