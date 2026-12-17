/**
 * Quartermaster Stacks: partial-stack transfers for Quartermaster.
 *
 * Quartermaster always moves a whole item stack and never merges stacks.
 * This add-on catches a drop before Quartermaster sees it (a capture
 * listener on `document` runs before Quartermaster's own listeners on the
 * sheet, actor directory entry or inventory popup) when:
 *   - the dragged stack has a quantity above 1 (it asks "how many?"), or
 *   - the receiving side already has a matching stack (it merges).
 * Anything else is left to Quartermaster untouched: single items with
 * nothing to merge, Loot Prep drags, compendium/world items, drops on the
 * vault itself, and Quartermaster's "Give to character" menu.
 *
 * The move runs on the active GM's client (players only have Observer
 * access to the vault actor), inside Quartermaster's operation coordinator
 * so it queues behind Quartermaster's own transfers, and writes the same
 * claim/commit entries to Quartermaster's transaction log.
 *
 * It also gives players an "Add Item" button in the Shared Party Inventory
 * (see "Players: add a custom item" below).
 */

const MODULE_ID = "qm-stacks";
const QM_ID = "quartermaster";
const QUERY_NAME = "qm-stacks.transfer";
const CREATE_QUERY_NAME = "qm-stacks.create";
const VERSION = "0.2.0";

// Item types that merge into an existing stack on arrival.
const MERGE_TYPES = new Set(["consumable", "loot"]);

// ------------------------------------------------------------
// Quartermaster lookups
// ------------------------------------------------------------

function qmApi() {
  const mod = game.modules.get(QM_ID);
  return mod?.active ? mod.api ?? null : null;
}

function getVault() {
  let storedId = null;
  try {
    storedId = game.settings.get(QM_ID, "backingActorId");
  } catch {
    /* setting not registered */
  }
  const isVault = (a) => !!a?.getFlag(QM_ID, "isQuartermasterBackingActor");
  const stored = storedId ? game.actors.get(storedId) : null;
  if (isVault(stored)) return stored;
  return game.actors.find(isVault) ?? null;
}

function isHidden(item) {
  return !!item?.getFlag?.(QM_ID, "hidden");
}

// ------------------------------------------------------------
// Stack matching
// ------------------------------------------------------------

/**
 * Find an existing stack on `actor` that `itemData` can merge into.
 * Same type, name and dnd5e identifier, same identified state and spent
 * uses, not hidden in Loot Prep.
 */
function findMergeTarget(actor, itemData, excludeId = null) {
  if (!actor || !MERGE_TYPES.has(itemData?.type)) return null;
  const sys = itemData.system ?? {};
  const identifier = sys.identifier ?? "";
  const identified = sys.identified !== false;
  const spent = sys.uses?.spent ?? 0;
  return actor.items.find((i) =>
    i.id !== excludeId &&
    i.id !== itemData._id &&
    i.type === itemData.type &&
    i.name === itemData.name &&
    (i.system.identifier ?? "") === identifier &&
    (i.system.identified !== false) === identified &&
    (i.system.uses?.spent ?? 0) === spent &&
    !isHidden(i)
  ) ?? null;
}

function quantityOf(item) {
  const q = item?.system?.quantity;
  return Number.isInteger(q) && q > 0 ? q : 1;
}

// ------------------------------------------------------------
// Client: intercept drops
// ------------------------------------------------------------

function parseDragData(event) {
  try {
    const raw = event.dataTransfer?.getData("text/plain");
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/** The actor a Quartermaster egress drop is landing on, found the same way Quartermaster binds its targets. */
function findDropActor(target) {
  // Quartermaster tags sheets it has bound; fall back to any open actor sheet
  // window (Quartermaster's dropActorSheetData hook covers those).
  const sheetEl = target.closest?.('[data-qm-actor-sheet-drop-bound="true"]') ??
    target.closest?.(".application.sheet, .app.sheet");
  if (sheetEl) {
    const app = foundry.applications.instances?.get(sheetEl.id) ??
      ui.windows?.[sheetEl.dataset.appid];
    const actor = app?.actor ?? app?.document;
    return actor?.documentName === "Actor" ? actor : null;
  }
  const dirEl = target.closest?.('[data-qm-actor-directory-drop-bound="true"]');
  if (dirEl) {
    return game.actors.get(dirEl.dataset.entryId ?? dirEl.dataset.documentId) ?? null;
  }
  return null;
}

/** Everything here is synchronous: dataTransfer and stopImmediatePropagation only work before the first await. */
function planDrop(event) {
  if (!qmApi()) return null;
  const data = parseDragData(event);
  if (!data || data.type !== "Item" || data.qmLootPrepDrag) return null;
  const vault = getVault();
  if (!vault) return null;

  if (data.qmEgressDrag) {
    // Vault -> character
    const src = fromUuidSync(data.qmSourceItemUuid ?? data.uuid);
    if (!src || src.parent?.id !== vault.id || isHidden(src)) return null;
    const dest = findDropActor(event.target);
    if (!dest || dest.id === vault.id) return null;
    const qty = quantityOf(src);
    if (qty <= 1 && !findMergeTarget(dest, src.toObject())) return null;
    return { direction: "egress", src, dest, qty };
  }

  // Character -> vault (dropped on the Shared Party Inventory popup)
  if (!event.target.closest?.(".quartermaster-inventory-root")) return null;
  if (!data.uuid) return null;
  const src = fromUuidSync(data.uuid);
  if (!src || src.documentName !== "Item") return null;
  const owner = src.parent;
  if (owner?.documentName !== "Actor" || owner.id === vault.id || !owner.isOwner) return null;
  const qty = quantityOf(src);
  if (qty <= 1 && !findMergeTarget(vault, src.toObject())) return null;
  return { direction: "ingress", src, dest: vault, qty };
}

function onDropCapture(event) {
  const plan = planDrop(event);
  if (!plan) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  for (const cls of ["qm-drop-target", "qm-actor-drop-target", "qm-actor-directory-drop-target"]) {
    for (const el of document.querySelectorAll(`.${cls}`)) el.classList.remove(cls);
  }
  void runPlan(plan).catch((err) => {
    console.error(`Quartermaster Stacks | transfer failed`, err);
    ui.notifications.error("Quartermaster Stacks: transfer failed. Check the console.");
  });
}

function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = String(text ?? "");
  return div.innerHTML;
}

async function askQuantity({ direction, src, qty }) {
  const taking = direction === "egress";
  const name = escapeHtml(src.name);
  const content = `
    <p>${taking ? "Take" : "Add"} how many <strong>${name}</strong>? (${qty} in this stack)</p>
    <div class="form-group">
      <label>Amount</label>
      <input type="number" name="qty" value="1" min="1" max="${qty}" step="1" autofocus>
    </div>`;
  const result = await foundry.applications.api.DialogV2.wait({
    window: { title: taking ? "Take from party inventory" : "Add to party inventory" },
    content,
    buttons: [
      {
        action: "amount",
        label: taking ? "Take" : "Add",
        icon: "fa-solid fa-check",
        default: true,
        callback: (event, button) => button.form.elements.qty.valueAsNumber
      },
      { action: "all", label: `All (${qty})`, callback: () => qty },
      { action: "cancel", label: "Cancel", callback: () => null }
    ],
    rejectClose: false
  });
  if (result === null || result === undefined) return null;
  if (!Number.isInteger(result) || result < 1 || result > qty) {
    ui.notifications.warn(`Quartermaster Stacks: enter a whole number from 1 to ${qty}.`);
    return null;
  }
  return result;
}

async function runPlan(plan) {
  const n = plan.qty > 1 ? await askQuantity(plan) : 1;
  if (!n) return;

  const payload = {
    direction: plan.direction,
    sourceItemUuid: plan.src.uuid,
    destActorUuid: plan.dest.uuid,
    quantity: n,
    requestId: `qms-${foundry.utils.randomID()}`,
    timestamp: Date.now()
  };

  let result;
  if (game.user.isGM) {
    result = await handleTransfer(payload, game.user);
  } else {
    const gm = game.users.activeGM;
    if (!gm) {
      ui.notifications.warn("Quartermaster Stacks: a GM must be online to move items.");
      return;
    }
    result = await gm.query(QUERY_NAME, payload, { timeout: 30000 });
  }

  if (result?.status === "success") {
    const name = plan.src.name;
    ui.notifications.info(plan.direction === "egress"
      ? `${plan.dest.name} took ${n} × ${name}.`
      : `Added ${n} × ${name} to the party inventory.`);
  } else {
    ui.notifications.warn(`Quartermaster Stacks: transfer refused (${result?.error ?? "no result"}).`);
  }
}

// ------------------------------------------------------------
// GM: perform the move
// ------------------------------------------------------------

const fail = (error) => ({ status: "failed", error });

async function handleTransfer(data, user) {
  const api = qmApi();
  const vault = getVault();
  if (!api || !vault) return fail("quartermaster-unavailable");
  if (!user) return fail("unknown-user");

  const { direction, sourceItemUuid, destActorUuid, requestId, timestamp } = data ?? {};
  if (!["egress", "ingress"].includes(direction)) return fail("bad-direction");
  if (typeof requestId !== "string" || !requestId.startsWith("qms-")) return fail("bad-request-id");
  if (typeof sourceItemUuid !== "string" || typeof destActorUuid !== "string") return fail("bad-payload");

  const src = await fromUuid(sourceItemUuid);
  const dest = await fromUuid(destActorUuid);
  if (src?.documentName !== "Item" || dest?.documentName !== "Actor") return fail("not-found");
  const srcActor = src.parent;
  if (srcActor?.documentName !== "Actor") return fail("source-not-on-actor");

  if (direction === "egress") {
    if (srcActor.id !== vault.id || dest.id === vault.id) return fail("not-a-vault-item");
    if (isHidden(src)) return fail("item-hidden");
    if (!user.isGM && !dest.testUserPermission(user, "OWNER")) return fail("not-owner");
  } else {
    if (dest.id !== vault.id || srcActor.id === vault.id) return fail("not-to-vault");
    if (!user.isGM && !srcActor.testUserPermission(user, "OWNER")) return fail("not-owner");
  }

  return await api.coordinator.executeOperation({
    resourceKeys: [`item:${src.id}`, `actor:${srcActor.id}`, `actor:${dest.id}`],
    requestId,
    operationType: `qmStacks:${direction}`,
    requester: user.id,
    timestamp,
    fn: () => moveStack({ api, direction, srcActor, srcId: src.id, dest, quantity: data.quantity, requestId, userId: user.id })
  });
}

async function moveStack({ api, direction, srcActor, srcId, dest, quantity, requestId, userId }) {
  // Re-read under the lock: another transfer may have changed the stack.
  const src = srcActor.items.get(srcId);
  if (!src) return fail("item-gone");
  if (direction === "egress" && isHidden(src)) return fail("item-hidden");
  const have = quantityOf(src);
  const n = quantity;
  if (!Number.isInteger(n) || n < 1 || n > have) return fail("bad-quantity");

  const LOG = api.claimCommit.LOG_TYPES;
  const types = direction === "egress"
    ? { claim: LOG.EGRESS_CLAIM, commit: LOG.EGRESS_COMMIT, failed: LOG.EGRESS_FAILED }
    : { claim: LOG.INGRESS_CLAIM, commit: LOG.INGRESS_COMMIT, failed: LOG.INGRESS_FAILED };

  // The moved part, as it was on the source (the log reads its quantity from here).
  const moved = src.toObject();
  moved.system.quantity = n;

  const sanitized = api.sanitization.sanitizeItemForTransfer(moved, dest, { sourceItemUuid: src.uuid });
  if (sanitized.system && "container" in sanitized.system) sanitized.system.container = null;

  const merge = findMergeTarget(dest, sanitized);
  const destItemId = merge ? merge.id : sanitized._id;
  const names = {
    sourceActorName: srcActor.name,
    sourceItemName: src.name,
    destActorName: dest.name
  };
  const extra = { qmStacks: { quantity: n, of: have, merged: !!merge } };

  await api.transactionLog.writeEntry({
    type: types.claim,
    requestId,
    userId,
    sourceActorId: srcActor.id,
    sourceItemId: src.id,
    sourceItemUuid: src.uuid,
    destActorId: dest.id,
    destItemId,
    destItemUuid: `Actor.${dest.id}.Item.${destItemId}`,
    itemData: moved,
    ...names,
    ...extra
  });

  const takeFromSource = () => (n === have
    ? srcActor.deleteEmbeddedDocuments("Item", [src.id])
    : src.update({ "system.quantity": have - n }));
  const addToDest = () => (merge
    ? merge.update({ "system.quantity": quantityOf(merge) + n })
    : dest.createEmbeddedDocuments("Item", [sanitized], { keepId: true }));

  // Same order as Quartermaster: the vault side moves first when it is the
  // source (players race for it), the vault side fills first when it is the
  // destination (the player only loses items once the vault has them).
  const steps = direction === "egress"
    ? [["source", takeFromSource], ["destination", addToDest]]
    : [["destination", addToDest], ["source", takeFromSource]];

  for (const [stage, step] of steps) {
    try {
      await step();
    } catch (err) {
      await api.transactionLog.writeEntry({
        type: types.failed,
        requestId,
        userId,
        stage,
        error: err?.message ?? String(err),
        itemData: moved,
        note: stage === steps[0][0]
          ? "Nothing moved."
          : "First half done, second failed; itemData holds the moved amount for recovery.",
        ...names,
        ...extra
      });
      return fail(`${stage}-failed`);
    }
  }

  await api.transactionLog.writeEntry({
    type: types.commit,
    requestId,
    userId,
    actualDestItemId: destItemId,
    matchesPredictedId: true,
    ...names,
    ...extra
  });

  return { status: "success", resultData: { quantity: n, merged: !!merge, destItemId } };
}

// ------------------------------------------------------------
// Players: add a custom item to the party inventory
// ------------------------------------------------------------
// Quartermaster's own "Create Item" button is GM-only (players only have
// Observer access to the vault). This adds a player button that sends a
// small form to the active GM, who creates the item and logs it.

const CREATE_TYPES = { loot: "Loot", consumable: "Consumable" };
const MAX_NAME = 100;
const MAX_DESCRIPTION = 2000;
const MAX_CREATE_QTY = 999;

function addPlayerCreateButton(app, element) {
  if (app?.id !== "quartermaster-inventory" || game.user.isGM || !qmApi()) return;
  const root = element instanceof HTMLElement ? element : app.element;
  const header = root?.querySelector(".qm-items .qm-section-header");
  if (!header || header.querySelector(".qms-add-item")) return;

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "qm-section-action-btn qms-add-item";
  btn.title = "Add a new item to the party inventory";
  btn.innerHTML = `<i class="fa-solid fa-plus"></i> Add Item`;
  btn.addEventListener("click", (event) => {
    event.preventDefault();
    void playerCreateItem().catch((err) => {
      console.error(`Quartermaster Stacks | add item failed`, err);
      ui.notifications.error("Quartermaster Stacks: could not add the item. Check the console.");
    });
  });
  header.append(btn);
}

async function askNewItem() {
  const typeOptions = Object.entries(CREATE_TYPES)
    .map(([value, label]) => `<option value="${value}">${label}</option>`).join("");
  const content = `
    <div class="form-group">
      <label>Name</label>
      <input type="text" name="name" maxlength="${MAX_NAME}" required autofocus>
    </div>
    <div class="form-group">
      <label>Type</label>
      <select name="type">${typeOptions}</select>
    </div>
    <div class="form-group">
      <label>Quantity</label>
      <input type="number" name="quantity" value="1" min="1" max="${MAX_CREATE_QTY}" step="1">
    </div>
    <div class="form-group stacked">
      <label>Description (optional)</label>
      <textarea name="description" rows="4" maxlength="${MAX_DESCRIPTION}"></textarea>
    </div>`;
  return await foundry.applications.api.DialogV2.wait({
    window: { title: "Add item to party inventory" },
    content,
    buttons: [
      {
        action: "add",
        label: "Add",
        icon: "fa-solid fa-plus",
        default: true,
        callback: (event, button) => {
          const f = button.form.elements;
          return {
            name: f.name.value,
            type: f.type.value,
            quantity: f.quantity.valueAsNumber,
            description: f.description.value
          };
        }
      },
      { action: "cancel", label: "Cancel", callback: () => null }
    ],
    rejectClose: false
  });
}

/** Shared by the player form and the GM check: returns cleaned values or an error code. */
function cleanNewItem(input) {
  const name = String(input?.name ?? "").replace(/\s+/g, " ").trim();
  if (!name) return { error: "name-required" };
  if (name.length > MAX_NAME) return { error: "name-too-long" };
  const type = String(input?.type ?? "");
  if (!(type in CREATE_TYPES)) return { error: "bad-type" };
  const quantity = input?.quantity;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_CREATE_QTY) return { error: "bad-quantity" };
  const description = String(input?.description ?? "").trim();
  if (description.length > MAX_DESCRIPTION) return { error: "description-too-long" };
  return { name, type, quantity, description };
}

async function playerCreateItem() {
  const input = await askNewItem();
  if (!input) return;
  const cleaned = cleanNewItem(input);
  if (cleaned.error) {
    const why = {
      "name-required": "give the item a name",
      "bad-quantity": `enter a whole number from 1 to ${MAX_CREATE_QTY}`
    }[cleaned.error] ?? cleaned.error;
    ui.notifications.warn(`Quartermaster Stacks: ${why}.`);
    return;
  }
  const gm = game.users.activeGM;
  if (!gm) {
    ui.notifications.warn("Quartermaster Stacks: a GM must be online to add items.");
    return;
  }
  const result = await gm.query(CREATE_QUERY_NAME, {
    ...cleaned,
    requestId: `qms-${foundry.utils.randomID()}`,
    timestamp: Date.now()
  }, { timeout: 30000 });
  if (result?.status === "success") {
    const merged = result.resultData?.merged ? " (added to the existing stack)" : "";
    ui.notifications.info(`Added ${cleaned.quantity} × ${cleaned.name} to the party inventory${merged}.`);
  } else {
    ui.notifications.warn(`Quartermaster Stacks: item not added (${result?.error ?? "no result"}).`);
  }
}

/** Plain text to HTML paragraphs, with everything escaped. */
function textToHtml(text) {
  if (!text) return "";
  return text.split(/\n{2,}/)
    .map((para) => `<p>${escapeHtml(para).replace(/\n/g, "<br>")}</p>`)
    .join("");
}

async function handleCreate(data, user) {
  const api = qmApi();
  const vault = getVault();
  if (!api || !vault) return fail("quartermaster-unavailable");
  if (!user) return fail("unknown-user");
  const { requestId, timestamp } = data ?? {};
  if (typeof requestId !== "string" || !requestId.startsWith("qms-")) return fail("bad-request-id");
  const item = cleanNewItem(data);
  if (item.error) return fail(item.error);

  return await api.coordinator.executeOperation({
    resourceKeys: [`actor:${vault.id}`],
    requestId,
    operationType: "qmStacks:create",
    requester: user.id,
    timestamp,
    fn: () => createInVault({ api, vault, item, requestId, user })
  });
}

async function createInVault({ api, vault, item, requestId, user }) {
  const itemData = {
    _id: foundry.utils.randomID(16),
    name: item.name,
    type: item.type,
    img: item.type === "consumable" ? "icons/svg/pill.svg" : "icons/svg/item-bag.svg",
    system: {
      quantity: item.quantity,
      identifier: item.name.slugify({ strict: true }),
      description: { value: textToHtml(item.description) }
    }
  };
  const merge = findMergeTarget(vault, itemData);
  const destItemId = merge ? merge.id : itemData._id;
  const LOG = api.claimCommit.LOG_TYPES;
  const names = {
    sourceActorName: `${user.character?.name ?? user.name} (new item)`,
    sourceItemName: item.name,
    destActorName: vault.name
  };
  const extra = { qmStacks: { created: true, quantity: item.quantity, merged: !!merge } };

  await api.transactionLog.writeEntry({
    type: LOG.INGRESS_CLAIM,
    requestId,
    userId: user.id,
    destActorId: vault.id,
    destItemId,
    destItemUuid: `Actor.${vault.id}.Item.${destItemId}`,
    itemData,
    ...names,
    ...extra
  });

  try {
    if (merge) await merge.update({ "system.quantity": quantityOf(merge) + item.quantity });
    else await vault.createEmbeddedDocuments("Item", [itemData], { keepId: true });
  } catch (err) {
    await api.transactionLog.writeEntry({
      type: LOG.INGRESS_FAILED,
      requestId,
      userId: user.id,
      stage: "create",
      error: err?.message ?? String(err),
      itemData,
      ...names,
      ...extra
    });
    return fail("create-failed");
  }

  await api.transactionLog.writeEntry({
    type: LOG.INGRESS_COMMIT,
    requestId,
    userId: user.id,
    actualDestItemId: destItemId,
    matchesPredictedId: true,
    ...names,
    ...extra
  });
  return { status: "success", resultData: { merged: !!merge, destItemId } };
}

// ------------------------------------------------------------
// Registration
// ------------------------------------------------------------

Hooks.once("init", () => {
  // Foundry v14 passes the authenticated sender in options.user.
  CONFIG.queries[QUERY_NAME] = async (data, options = {}) => {
    if (!game.user.isActiveGM) return fail("not-active-gm");
    return await handleTransfer(data, options.user ?? null);
  };
  CONFIG.queries[CREATE_QUERY_NAME] = async (data, options = {}) => {
    if (!game.user.isActiveGM) return fail("not-active-gm");
    return await handleCreate(data, options.user ?? null);
  };
  document.addEventListener("drop", onDropCapture, true);
  Hooks.on("renderApplicationV2", addPlayerCreateButton);
});

Hooks.once("ready", () => {
  if (!qmApi()) {
    console.warn(`Quartermaster Stacks | Quartermaster is not active; nothing to do.`);
    return;
  }
  console.log(`Quartermaster Stacks | v${VERSION} ready`);
});
