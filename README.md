# Quartermaster Stacks

An add-on for the [Quartermaster](https://github.com/Lipton1010/quartermaster) party inventory module
for Foundry VTT.

- **Move part of a stack.** When a stack goes into or out of the Shared Party Inventory, you're asked
  how many to move.
- **Merge stacks.** Matching consumables and loot are merged into one stack.
- **Add custom items.** Players get an "Add Item" button to add custom Loot or Consumable items to the
  party inventory (the GM's client creates them).

Everything is written to Quartermaster's transaction log.

## Install

In Foundry: **Add-on Modules → Install Module**, paste this into **Manifest URL**, and click Install:

```
https://github.com/mhyde777/qm-stacks/releases/latest/download/module.json
```

Foundry will offer to install Quartermaster too if you don't have it. Then enable both in your world
under **Manage Modules**.

## Requirements

- Foundry VTT 13 or 14
- Quartermaster 0.1.16 or later

This module works closely with Quartermaster's internals, so a Quartermaster update can break it. If
that happens, open an issue.

## Feedback

Ideas and bugs are welcome: [open an issue](https://github.com/mhyde777/qm-stacks/issues/new/choose) and pick
**Feature request** or **Bug report**. This module doesn't take code contributions, so please don't
open pull requests.

## License

MIT
