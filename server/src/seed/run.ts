import bcrypt from 'bcryptjs';
import { Types } from 'mongoose';
import { modulePath } from '@cms/shared';
import { env } from '../config/env.js';
import { AuditLog, Media, Migration, Module, SubTask, User, Version, type UserDoc } from '../models/index.js';
import { moduleSearchText, moduleToSnapshot, subTaskSearchText, subTaskToSnapshot, type ModuleSnapshot, type SubTaskSnapshot } from '../services/content.js';
import { saveVersion } from '../services/versioning.js';
import { configurationModules, partialClosureModule, reschedulingModule, teamReportsModule, userManagementModule } from './configuration.js';
import { RESCHEDULE_NOTES, RESCHEDULE_NOTES_V1, RESCHEDULE_NOTES_V2 } from './rescheduling-notes.js';
import { modules as lifecycleModules, type SeedModule, type Shot } from './content.js';
import { impactAnalysisModule } from './impact-analysis.js';
import { OLD_SIGNED_IN, planInventoryModule } from './plan-inventory.js';

/**
 * Insert seed modules with their sub-tasks, media, initial versions and "published" audit entries.
 * Lifecycle content uses placeholder mock-ups; configuration content uses real SOP screenshots.
 */
async function seedModules(
  seeds: SeedModule[],
  admin: UserDoc,
  /**
   * replaceExisting: overwrite a module with the same slug and replace all its walkthroughs.
   * updateExisting: overwrite the module's own text but keep its walkthroughs, adding only missing ones.
   * In both cases the module record (id, order, status) is kept, so bookmarks and history survive.
   */
  opts: { replaceExisting?: boolean; updateExisting?: boolean; changeNote?: string } = {},
) {
  // Placeholder screens are shared by the lifecycle modules' steps.
  let placeholders: Types.ObjectId[] = [];
  if (seeds.some((m) => m.subTasks.some((s) => s.steps.some((st) => st.images)))) {
    const docs = await Media.insertMany(
      Array.from({ length: 8 }, (_, i) => ({
        url: `/placeholders/screen-${i + 1}.svg`,
        type: 'image',
        caption: `Placeholder screenshot ${i + 1}`,
        altText: 'Placeholder screenshot of the CMS interface',
        mimeType: 'image/svg+xml',
        uploadedBy: admin._id,
      })),
    );
    placeholders = docs.map((d) => d._id);
  }
  let placeholderIdx = 0;

  // One media record per distinct screenshot path, reused wherever the same image appears.
  const shotIds = new Map<string, Types.ObjectId>();
  const mediaFor = async (s: Shot) => {
    const known = shotIds.get(s.src);
    if (known) return known;
    const existingMedia = await Media.findOne({ url: s.src }).select('_id').lean();
    if (existingMedia) {
      shotIds.set(s.src, existingMedia._id as Types.ObjectId);
      return existingMedia._id as Types.ObjectId;
    }
    const doc = await Media.create({ url: s.src, type: 'image', caption: s.caption ?? '', altText: s.alt, mimeType: 'image/webp', uploadedBy: admin._id });
    shotIds.set(s.src, doc._id);
    return doc._id;
  };

  const slugToId = new Map((await SubTask.find().select('slug').lean()).map((s) => [s.slug, s._id as Types.ObjectId]));
  const pendingRelated: { id: Types.ObjectId; related: string[] }[] = [];
  const created: Types.ObjectId[] = [];
  const now = Date.now();

  for (const m of seeds) {
    const section = m.section ?? 'lifecycle';
    // When replacing, update the existing record in place so its id (bookmarks, history) is kept.
    const existing = opts.replaceExisting || opts.updateExisting ? await Module.findOne({ slug: m.slug }) : null;
    const last = await Module.findOne({ section }).sort({ order: -1 }).select('order').lean();
    const order = existing?.order ?? (last?.order ?? 0) + 1;
    // Configuration topics without a screenshot get no hero; lifecycle placeholders get an illustration.
    const hero = m.hero === null
      ? null
      : m.hero
      ? await mediaFor(m.hero)
      : existing && opts.updateExisting
        ? ((existing.heroMedia as Types.ObjectId | null) ?? null)
        : section === 'configuration'
          ? null
          : (
          await Media.create({
            url: `/placeholders/hero-${((order - 1) % 3) + 1}.svg`,
            type: 'image',
            caption: `${m.title} overview`,
            altText: `Illustration for ${m.title}`,
            mimeType: 'image/svg+xml',
            uploadedBy: admin._id,
          })
        )._id;

    const snap: ModuleSnapshot = {
      title: m.title,
      slug: m.slug,
      section,
      icon: m.icon,
      summary: m.summary,
      e2eContent: { html: m.e2e.trim(), json: null },
      flowSteps: m.flow.map(([title, description]) => ({ title, description })),
      heroMedia: hero ? String(hero) : null,
      guidelines: m.guidelines.map(([type, text]) => ({ type, text })),
      faqs: m.faqs.map(([q, a]) => ({ q, a })),
    };
    const fields = { ...snap, heroMedia: hero, updatedBy: admin._id, searchText: moduleSearchText(snap) };
    let mod;
    let versionNumber = 1;
    let subSeeds = m.subTasks;
    let firstOrder = 1;
    if (existing) {
      if (opts.replaceExisting) {
        const old = await SubTask.find({ moduleId: existing._id }).select('_id').lean();
        await SubTask.updateMany({}, { $pull: { relatedSubTaskIds: { $in: old.map((o) => o._id) } } });
        await SubTask.deleteMany({ moduleId: existing._id });
      } else {
        const kept = await SubTask.find({ moduleId: existing._id }).select('slug order').lean();
        const have = new Set(kept.map((k) => k.slug));
        subSeeds = m.subTasks.filter((st) => !have.has(st.slug));
        firstOrder = Math.max(0, ...kept.map((k) => k.order ?? 0)) + 1;
      }
      existing.set({ ...fields, pendingDraft: null, pendingDraftBy: null, pendingDraftAt: null });
      mod = await existing.save();
      const lastVersion = await Version.findOne({ entityType: 'module', entityId: mod._id }).sort({ versionNumber: -1 }).lean();
      versionNumber = (lastVersion?.versionNumber ?? 0) + 1;
    } else {
      mod = await Module.create({ ...fields, order, status: 'published', publishedAt: new Date() });
    }
    await Version.create({ entityType: 'module', entityId: mod._id, versionNumber, snapshot: snap, changedFields: Object.keys(snap), changedBy: admin._id, changedByName: admin.name, changeNote: opts.changeNote ?? (existing ? 'Replaced with the CRQ Workflow SOP content' : 'Initial content') });

    for (const [i0, s] of subSeeds.entries()) {
      const si = firstOrder - 1 + i0;
      const steps = [];
      for (const st of s.steps) {
        const media: string[] = [];
        for (let i = 0; i < (st.images ?? 0); i++) media.push(String(placeholders[placeholderIdx++ % placeholders.length]));
        for (const sh of st.shots ?? []) media.push(String(await mediaFor(sh)));
        steps.push({ title: st.title, content: { html: st.html, json: null }, media, callout: st.callout ?? null });
      }
      const sSnap: SubTaskSnapshot = {
        moduleId: String(mod._id),
        title: s.title,
        slug: s.slug,
        summary: s.summary,
        prerequisites: s.prerequisites,
        expectedOutcome: s.expectedOutcome,
        steps,
        relatedSubTaskIds: [],
      };
      const sub = await SubTask.create({
        ...sSnap,
        moduleId: mod._id,
        steps: steps.map((st, i) => ({ ...st, order: i + 1, media: st.media.map((x) => new Types.ObjectId(x)) })),
        order: si + 1,
        status: 'published',
        publishedAt: new Date(),
        updatedBy: admin._id,
        searchText: subTaskSearchText(sSnap),
      });
      slugToId.set(s.slug, sub._id);
      created.push(sub._id);
      if (s.related?.length) pendingRelated.push({ id: sub._id, related: s.related });
      await AuditLog.create({ userId: admin._id, userName: admin.name, action: 'publish', entityType: 'subtask', entityId: sub._id, entityTitle: sub.title, path: modulePath(section, mod.slug, sub.slug), visibleToViewers: true, timestamp: new Date(now - (seeds.length - order) * 60_000 + si * 1_000) });
    }
    await AuditLog.create({ userId: admin._id, userName: admin.name, action: 'publish', entityType: 'module', entityId: mod._id, entityTitle: mod.title, path: modulePath(section, mod.slug), visibleToViewers: true, timestamp: new Date(now - (seeds.length - order) * 60_000) });
  }

  // Related sub-tasks need every sub-task id, so link them in a second pass, then version them.
  for (const { id, related } of pendingRelated) {
    const ids = related.map((r) => slugToId.get(r)).filter(Boolean) as Types.ObjectId[];
    await SubTask.updateOne({ _id: id }, { $set: { relatedSubTaskIds: ids } });
  }
  for (const sub of await SubTask.find({ _id: { $in: created } }).lean()) {
    await Version.create({
      entityType: 'subtask',
      entityId: sub._id,
      versionNumber: 1,
      snapshot: subTaskToSnapshot(sub),
      changedFields: ['title', 'summary', 'steps'],
      changedBy: admin._id,
      changedByName: admin.name,
      changeNote: 'Initial content',
    });
  }
  await Promise.all([Module.syncIndexes(), SubTask.syncIndexes()]);
  return created.length;
}

/** Content added after the first release. Each runs once per database; a deleted module is not re-added. */
const MIGRATIONS: { name: string; run: (admin: UserDoc) => Promise<void> }[] = [
  {
    name: '2026-11-modules-section-field',
    run: async () => {
      await Module.updateMany({ section: { $exists: false } }, { $set: { section: 'lifecycle' } });
    },
  },
  {
    name: '2026-11-configuration-section',
    run: async (admin) => {
      const existing = new Set((await Module.find({ slug: { $in: configurationModules.map((m) => m.slug) } }).select('slug').lean()).map((m) => m.slug));
      const missing = configurationModules.filter((m) => !existing.has(m.slug));
      if (!missing.length) return;
      const n = await seedModules(missing, admin);
      console.log(`Added Configuration & management: ${missing.length} topics, ${n} walkthroughs`);
    },
  },
  {
    // Stage 1 now comes from the CRQ Workflow SOP, which replaces the separate configuration topic.
    name: '2026-11-plan-inventory-from-crq-workflow',
    run: async (admin) => {
      const crq = await Module.findOne({ slug: 'crq-workflow' });
      if (crq) {
        const subs = await SubTask.find({ moduleId: crq._id }).select('_id').lean();
        await SubTask.updateMany({}, { $pull: { relatedSubTaskIds: { $in: subs.map((s) => s._id) } } });
        await SubTask.deleteMany({ moduleId: crq._id });
        await crq.deleteOne();
      }
      await seedModules([planInventoryModule], admin, { replaceExisting: true });
      // Re-link "Sign in to CHM" to the new "Find a CRQ" walkthrough in stage 1.
      const pi = await Module.findOne({ slug: planInventoryModule.slug }).select('_id').lean();
      const find = pi && (await SubTask.findOne({ moduleId: pi._id, slug: 'find-a-crq' }).select('_id').lean());
      if (find) await SubTask.updateOne({ slug: 'sign-in-to-chm' }, { $addToSet: { relatedSubTaskIds: find._id } });
    },
  },
  {
    // Configuration topics moved from /modules/... to /configuration/...; fix links in the activity history.
    name: '2026-11-configuration-paths',
    run: async () => {
      const slugs = (await Module.find({ section: 'configuration' }).select('slug').lean()).map((m) => m.slug);
      for (const slug of slugs) {
        const logs = await AuditLog.find({ path: { $regex: `^/modules/${slug}(/|#|$)` } }).select('path').lean();
        for (const l of logs) await AuditLog.updateOne({ _id: l._id }, { $set: { path: l.path!.replace('/modules/', '/configuration/') } });
      }
    },
  },
  {
    // Team Management gains edit/delete walkthroughs; new User Management topic; the areas are
    // renamed in the UI (CRQ lifecycle / CMS lifecycle), so update text that named the old areas.
    name: '2026-11-team-actions-user-management',
    run: async (admin) => {
      const team = configurationModules.find((m) => m.slug === 'team-management');
      const gettingStarted = configurationModules.find((m) => m.slug === 'getting-started-with-chm');
      const update = [team, gettingStarted].filter((m): m is SeedModule => Boolean(m));
      const present = new Set((await Module.find({ slug: { $in: update.map((m) => m.slug) } }).select('slug').lean()).map((m) => m.slug));
      const toUpdate = update.filter((m) => present.has(m.slug)); // never re-add a topic an admin deleted
      if (toUpdate.length) await seedModules(toUpdate, admin, { updateExisting: true, changeNote: 'Added team member actions and User Management' });

      if (!(await Module.exists({ slug: userManagementModule.slug }))) await seedModules([userManagementModule], admin);

      // Place User Management straight after Team Management.
      const config = await Module.find({ section: 'configuration' }).sort({ order: 1 }).select('slug').lean();
      const slugs = config.map((c) => c.slug).filter((s) => s !== userManagementModule.slug);
      const at = slugs.indexOf('team-management');
      if (at >= 0) slugs.splice(at + 1, 0, userManagementModule.slug);
      else slugs.push(userManagementModule.slug);
      await Module.bulkWrite(slugs.map((slug, i) => ({ updateOne: { filter: { slug }, update: { $set: { order: i + 1 } } } })));

      await SubTask.updateMany({ prerequisites: OLD_SIGNED_IN }, { $set: { 'prerequisites.$': 'Signed in to CHM (see “Sign in to CHM” under Getting started with CHM)' } });
    },
  },
  {
    // User Management rewritten from screenshots of the Add New User wizard.
    name: '2026-11-user-management-screens',
    run: async (admin) => {
      if (!(await Module.exists({ slug: userManagementModule.slug }))) return; // deleted by an admin: leave it
      await seedModules([userManagementModule], admin, { replaceExisting: true, changeNote: 'Rewritten from the Add New User screenshots' });
    },
  },
  {
    // View, edit and ⋮ actions (permissions, reset password, remove) on each user.
    name: '2026-11-user-management-actions',
    run: async (admin) => {
      if (!(await Module.exists({ slug: userManagementModule.slug }))) return;
      await seedModules([userManagementModule], admin, { updateExisting: true, changeNote: 'Added view, edit, permissions, reset password and remove user' });
    },
  },  {
    // CRQ Rescheduling topic, and a pointer to it on the stages where rescheduling is allowed.
    name: '2026-11-crq-rescheduling',
    run: async (admin) => {
      if (!(await Module.exists({ slug: reschedulingModule.slug }))) await seedModules([reschedulingModule], admin);
      for (const [slug, note] of Object.entries(RESCHEDULE_NOTES_V1)) {
        const doc = await Module.findOne({ slug });
        if (!doc || doc.guidelines.some((g) => g.text === note.guideline[1])) continue;
        doc.guidelines.push({ type: note.guideline[0], text: note.guideline[1] });
        doc.faqs.push({ q: note.faq[0], a: note.faq[1] });
        const snap = moduleToSnapshot(doc.toObject());
        doc.set({ searchText: moduleSearchText(snap), updatedBy: admin._id });
        await doc.save();
        await saveVersion({ entityType: 'module', entityId: doc._id, snapshot: snap, user: { id: String(admin._id), name: admin.name, email: admin.email, role: 'admin' }, changeNote: 'Added rescheduling note' });
      }
    },
  },
  {
    // User Log Details and Audit Log walkthroughs; new Team Reports topic, placed after Roster.
    name: '2026-11-user-logs-team-reports',
    run: async (admin) => {
      if (await Module.exists({ slug: userManagementModule.slug })) {
        await seedModules([userManagementModule], admin, { updateExisting: true, changeNote: 'Added User Log Details and Audit Log' });
      }
      if (await Module.exists({ slug: teamReportsModule.slug })) return;
      await seedModules([teamReportsModule], admin);
      const config = await Module.find({ section: 'configuration' }).sort({ order: 1 }).select('slug').lean();
      const slugs = config.map((c) => c.slug).filter((x) => x !== teamReportsModule.slug);
      const at = slugs.indexOf('roster');
      slugs.splice(at >= 0 ? at + 1 : slugs.length, 0, teamReportsModule.slug);
      await Module.bulkWrite(slugs.map((slug, i) => ({ updateOne: { filter: { slug }, update: { $set: { order: i + 1 } } } })));
    },
  },
  {
    // Stage 2 rewritten from the team's Impact Analysis steps; images are added later in the editor.
    name: '2026-11-impact-analysis-steps',
    run: async (admin) => {
      if (!(await Module.exists({ slug: impactAnalysisModule.slug }))) return; // deleted by an admin: leave it
      await seedModules([impactAnalysisModule], admin, { replaceExisting: true, changeNote: 'Rewritten from the team’s Impact Analysis steps' });
      // Stage 1's last walkthrough now points to the new Impact Analysis walkthrough.
      const ia = await Module.findOne({ slug: impactAnalysisModule.slug }).select('_id').lean();
      const pi = await Module.findOne({ slug: planInventoryModule.slug }).select('_id').lean();
      const target = ia && (await SubTask.findOne({ moduleId: ia._id, slug: 'review-impact-analysis-data' }).select('_id').lean());
      if (target && pi) {
        await SubTask.updateOne({ moduleId: pi._id, slug: 'review-plan-inventory-and-submit' }, { $addToSet: { relatedSubTaskIds: target._id } });
      }
    },
  },
  {
    // Finalized rescheduling rules: one reschedule per CRQ, no rescheduling by the stage teams (they
    // mark the stage Fail), MOP Validation re-triggered after long delays, plus test cases.
    name: '2026-11-rescheduling-final',
    run: async (admin) => {
      if (await Module.exists({ slug: reschedulingModule.slug })) {
        await seedModules([reschedulingModule], admin, { replaceExisting: true, changeNote: 'Updated to the finalized rescheduling scenarios' });
      }
      const slugs = new Set([...Object.keys(RESCHEDULE_NOTES_V1), ...Object.keys(RESCHEDULE_NOTES_V2)]);
      for (const slug of slugs) {
        const doc = await Module.findOne({ slug });
        if (!doc) continue;
        const old = RESCHEDULE_NOTES_V1[slug];
        const note = RESCHEDULE_NOTES_V2[slug];
        let changed = false;
        if (old) {
          // Remove only the exact text added by the earlier migration; admin edits are left alone.
          const g = doc.guidelines.filter((x) => x.text !== old.guideline[1]);
          const f = doc.faqs.filter((x) => !(x.q === old.faq[0] && x.a === old.faq[1]));
          if (g.length !== doc.guidelines.length || f.length !== doc.faqs.length) {
            doc.set({ guidelines: g, faqs: f });
            changed = true;
          }
        }
        if (note && !doc.guidelines.some((x) => x.text === note.guideline[1])) {
          doc.guidelines.push({ type: note.guideline[0], text: note.guideline[1] });
          doc.faqs.push({ q: note.faq[0], a: note.faq[1] });
          changed = true;
        }
        if (!changed) continue;
        const snap = moduleToSnapshot(doc.toObject());
        doc.set({ searchText: moduleSearchText(snap), updatedBy: admin._id });
        await doc.save();
        await saveVersion({ entityType: 'module', entityId: doc._id, snapshot: snap, user: { id: String(admin._id), name: admin.name, email: admin.email, role: 'admin' }, changeNote: 'Updated rescheduling note' });
      }
    },
  },
  {
    // Rescheduling per the final CAB & Approvals document; partial completion gets its own topic.
    name: '2026-11-rescheduling-v3-partial-closure',
    run: async (admin) => {
      if (await Module.exists({ slug: reschedulingModule.slug })) {
        await seedModules([reschedulingModule], admin, { replaceExisting: true, changeNote: 'Updated to CRQ Rescheduling Scenarios & Logics' });
      }
      if (!(await Module.exists({ slug: partialClosureModule.slug }))) {
        await seedModules([partialClosureModule], admin);
        const config = await Module.find({ section: 'configuration' }).sort({ order: 1 }).select('slug').lean();
        const order = config.map((c) => c.slug).filter((x) => x !== partialClosureModule.slug);
        const at = order.indexOf(reschedulingModule.slug);
        order.splice(at >= 0 ? at + 1 : order.length, 0, partialClosureModule.slug);
        await Module.bulkWrite(order.map((slug, i) => ({ updateOne: { filter: { slug }, update: { $set: { order: i + 1 } } } })));
      }
      // Replace earlier rescheduling notes on the stage pages (only where the text is unedited).
      const previous = [RESCHEDULE_NOTES_V1, RESCHEDULE_NOTES_V2];
      const slugs = new Set([...previous.flatMap((p) => Object.keys(p)), ...Object.keys(RESCHEDULE_NOTES)]);
      for (const slug of slugs) {
        const doc = await Module.findOne({ slug });
        if (!doc) continue;
        const oldNotes = previous.map((p) => p[slug]).filter(Boolean);
        const g = doc.guidelines.filter((x) => !oldNotes.some((o) => o.guideline[1] === x.text));
        const f = doc.faqs.filter((x) => !oldNotes.some((o) => o.faq[0] === x.q && o.faq[1] === x.a));
        let changed = g.length !== doc.guidelines.length || f.length !== doc.faqs.length;
        if (changed) doc.set({ guidelines: g, faqs: f });
        const note = RESCHEDULE_NOTES[slug];
        if (note && !doc.guidelines.some((x) => x.text === note.guideline[1])) {
          doc.guidelines.push({ type: note.guideline[0], text: note.guideline[1] });
          doc.faqs.push({ q: note.faq[0], a: note.faq[1] });
          changed = true;
        }
        if (!changed) continue;
        const snap = moduleToSnapshot(doc.toObject());
        doc.set({ searchText: moduleSearchText(snap), updatedBy: admin._id });
        await doc.save();
        await saveVersion({ entityType: 'module', entityId: doc._id, snapshot: snap, user: { id: String(admin._id), name: admin.name, email: admin.email, role: 'admin' }, changeNote: 'Updated rescheduling note' });
      }
    },
  },
  {
    // Test cases rewritten as guidelines on CRQ Rescheduling and Partial Closure (walkthroughs kept).
    name: '2026-11-rescheduling-guidelines',
    run: async (admin) => {
      const present = new Set((await Module.find({ slug: { $in: [reschedulingModule.slug, partialClosureModule.slug] } }).select('slug').lean()).map((m) => m.slug));
      const mods = [reschedulingModule, partialClosureModule].filter((m) => present.has(m.slug));
      if (mods.length) await seedModules(mods, admin, { updateExisting: true, changeNote: 'Test cases rewritten as guidelines' });
    },
  },
  {
    // NOC rescheduling walkthrough rewritten from the current-CMS guide (Reschedule CRQ wizard).
    name: '2026-11-noc-reschedule-wizard',
    run: async (admin) => {
      if (!(await Module.exists({ slug: reschedulingModule.slug }))) return;
      await seedModules([reschedulingModule], admin, { replaceExisting: true, changeNote: 'NOC rescheduling steps from the current CMS screens' });
    },
  },
];

/** Run pending migrations. Safe to call on every start. */
export async function runMigrations() {
  const admin = await User.findOne({ role: 'admin' }).sort({ createdAt: 1 });
  if (!admin) return; // nothing seeded yet; runSeed handles a fresh database
  const done = new Set((await Migration.find().lean()).map((m) => m.name));
  for (const m of MIGRATIONS) {
    if (done.has(m.name)) continue;
    await m.run(admin);
    await Migration.create({ name: m.name });
    console.log(`Migration applied: ${m.name}`);
  }
}

/** Create the admin account and sample content. Expects an open database connection. */
export async function runSeed({ reset = false }: { reset?: boolean } = {}) {
  let admin = await User.findOne({ email: env.SEED_ADMIN_EMAIL });
  if (!admin) {
    admin = await User.create({
      name: 'CMS Admin',
      email: env.SEED_ADMIN_EMAIL,
      passwordHash: await bcrypt.hash(env.SEED_ADMIN_PASSWORD, 12),
      role: 'admin',
    });
    console.log(`Created admin ${env.SEED_ADMIN_EMAIL}`);
  } else {
    console.log(`Admin ${env.SEED_ADMIN_EMAIL} already exists`);
  }

  if (reset) {
    await Promise.all([Module.deleteMany({}), SubTask.deleteMany({}), Media.deleteMany({}), Version.deleteMany({}), AuditLog.deleteMany({}), Migration.deleteMany({})]);
    console.log('Cleared existing content');
  } else if (await Module.estimatedDocumentCount()) {
    console.log('Content already present. Applying any pending content updates; run with --reset to replace everything.');
    await runMigrations();
    return;
  }

  const n = await seedModules([...lifecycleModules, ...configurationModules], admin);
  // Fresh content already includes everything the migrations would add.
  await Migration.insertMany(MIGRATIONS.map((m) => ({ name: m.name })));
  console.log(`Seeded ${lifecycleModules.length + configurationModules.length} modules and ${n} walkthroughs`);
}
