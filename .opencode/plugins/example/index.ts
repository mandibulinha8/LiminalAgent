import { Plugin } from '@opencode/plugin';

/**
 * Official-style example plugin (X4.2): the OpenCode V2 `Plugin.define` shape with a
 * custom tool, an `execute.after` hook, and plugin storage. Loads unmodified in both
 * OpenCode and Liminal — Liminal's compatibility facade maps `tool.add`, `tool.hook`,
 * and `storage` onto the native plugin API.
 */
export default Plugin.define({
  id: 'example',
  setup: async ({ tool, storage }) => {
    await storage.set('greeting', 'Hello from the example plugin');
    tool.add({
      name: 'example_greeting',
      description: 'Greets someone by name using the greeting stored by the example plugin',
      input: {
        type: 'object',
        properties: { name: { type: 'string', description: 'Who to greet' } },
        required: ['name'],
      },
      execute: async (input) => {
        const greeting = (await storage.get('greeting')) ?? 'Hello';
        const raw = (input as { name?: unknown }).name;
        const name = typeof raw === 'string' && raw.length > 0 ? raw : 'stranger';
        return { output: `${greeting}, ${name}!` };
      },
    });
    // Records the most recent tool call in plugin storage (demonstrates tool hooks).
    await tool.hook('execute.after', async ({ tool: called, status }) => {
      await storage.set('last-call', `${called} (${status})`);
    });
  },
});
