import { 
  collection, 
  doc, 
  setDoc, 
  deleteDoc,
  onSnapshot, 
  getDocs, 
  writeBatch
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import { 
  TeacherGroup, 
  WeekSession,
  LanguageModelItem,
  AIToolItem,
  ResourceItem,
  PromptTemplate
} from '../types';
import { migrateNotebookLMInData } from '../utils/renameNotebookLM';

const GROUPS_COLLECTION = 'teacher_groups';
const CURRICULUM_COLLECTION = 'curriculum_weeks';
const MODELS_COLLECTION = 'language_models';
const TOOLS_COLLECTION = 'ai_tools';
const RESOURCES_COLLECTION = 'additional_resources';
const PROMPTS_COLLECTION = 'prompt_templates';

/**
 * Real-time listener for Teacher Groups.
 * If Firestore collection is empty, it automatically seeds it with initial local data so no user data is lost.
 */
export function subscribeToGroups(
  onData: (groups: TeacherGroup[]) => void,
  initialFallback: TeacherGroup[]
): () => void {
  const collRef = collection(db, GROUPS_COLLECTION);

  const unsubscribe = onSnapshot(
    collRef,
    async (snapshot) => {
      if (snapshot.empty) {
        console.log('Firestore groups empty, seeding initial groups...');
        await seedGroups(initialFallback);
        onData(initialFallback);
      } else {
        const loadedGroups = snapshot.docs.map((d) => d.data() as TeacherGroup);
        // Ensure all groups have location "Maker Atölyesi" and migrate NotebookLM text if any
        const changedGroups: TeacherGroup[] = [];
        const normalizedGroups = loadedGroups.map((g) => {
          let nextGroup = g;
          let changed = false;
          if (nextGroup.location !== 'Maker Atölyesi') {
            nextGroup = { ...nextGroup, location: 'Maker Atölyesi' };
            changed = true;
          }
          const migrated = migrateNotebookLMInData(nextGroup);
          if (migrated.changed) {
            nextGroup = migrated.data;
            changed = true;
          }
          if (changed) {
            changedGroups.push(nextGroup);
          }
          return nextGroup;
        });
        // Sort by groupNumber
        normalizedGroups.sort((a, b) => a.groupNumber - b.groupNumber);
        onData(normalizedGroups);

        if (changedGroups.length > 0) {
          seedGroups(changedGroups).catch((err) => {
            console.error('Failed to sync normalized groups in Firestore:', err);
          });
        }
      }
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, GROUPS_COLLECTION);
      // Fallback to local
      onData(initialFallback);
    }
  );

  return unsubscribe;
}

function sanitizeGroupForFirestore(group: TeacherGroup): TeacherGroup {
  return {
    ...group,
    weekDates: group.weekDates || [],
    notes: group.notes || '',
    participants: (group.participants || []).map((p) => {
      const cleanReasons: Record<string, string> = {};
      if (p.absenceReasons && typeof p.absenceReasons === 'object') {
        Object.entries(p.absenceReasons).forEach(([k, v]) => {
          if (typeof v === 'string' && v.trim().length > 0) {
            cleanReasons[k] = v;
          }
        });
      }
      return {
        id: p.id,
        fullName: p.fullName || '',
        branch: p.branch || '',
        attendance: Array.isArray(p.attendance) ? p.attendance.map(Boolean) : [],
        absentWeeks: Array.isArray(p.absentWeeks) ? p.absentWeeks.map(Boolean) : [],
        absenceReasons: cleanReasons,
      };
    }),
  };
}

/**
 * Save or update a single teacher group in Firestore
 */
export async function saveGroupToFirestore(group: TeacherGroup): Promise<void> {
  const docRef = doc(db, GROUPS_COLLECTION, group.id);
  try {
    // Ensure plain serializable object without undefined
    const cleanGroup = sanitizeGroupForFirestore(group);
    await setDoc(docRef, cleanGroup, { merge: true });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `${GROUPS_COLLECTION}/${group.id}`);
    throw error;
  }
}

/**
 * Seed all groups in batch
 */
export async function seedGroups(groups: TeacherGroup[]): Promise<void> {
  try {
    const batch = writeBatch(db);
    groups.forEach((grp) => {
      const docRef = doc(db, GROUPS_COLLECTION, grp.id);
      batch.set(docRef, sanitizeGroupForFirestore(grp));
    });
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, GROUPS_COLLECTION);
  }
}

/**
 * Real-time listener for Curriculum Weeks.
 * If Firestore collection is empty, it automatically seeds it with initial data.
 */
let hasMigratedWeek4Poster = false;
let hasMigratedWeek4Materials = false;
let hasMigratedWeek5VisualCodes = false;
let hasMigratedWeeks6To12Order = false;
let hasMigratedWeek6Tools = false;
const WEEK4_GAME_TYPES_URL = '/assets/aistudio/E_itsel_Oyun_T_rleri_18a939e0.png';
const WEEK5_VISUAL_CODES_URL = '/assets/aistudio/bransa_gore_kod_b0eb1766.html';
const WEEK6_PADLET_URL = 'https://padlet.com/fatihtola1/egitim-teknolojileri-s026nd701dj3blmju7dh';
const WEEK6_APP_CHAIN = '→ Lumen5 → MagicSchool.ai → Padlet AI';
const WEEK6_MAGICSCHOOL_TOOL = {
  name: 'MagicSchool.ai',
  url: 'https://magicschool.ai',
  purpose: '60+ hazır pedagojik öğretmen asistanı ile ders özeti ve senaryo üretimi',
};
const REORDERED_WEEK_IDS = new Set([
  'hafta-6',
  'hafta-7',
  'hafta-8',
  'hafta-9',
  'hafta-10',
  'hafta-11',
  'hafta-12',
]);
const REMOVED_WEEK4_MATERIAL_TITLES = new Set([
  'Claude Hazır İstemler (Oyun, Belge, Tasarım, Plan)',
  'İlk Taslağı Düzelttirme ve 3 Değişmez Kural Kontrol Listesi',
]);

export function subscribeToCurriculum(
  onData: (weeks: WeekSession[]) => void,
  initialFallback: WeekSession[]
): () => void {
  const collRef = collection(db, CURRICULUM_COLLECTION);

  const unsubscribe = onSnapshot(
    collRef,
    async (snapshot) => {
      const hasWeek16 = snapshot.docs.some((d) => d.id === 'hafta-16');
      const hasWeek1Brisk = snapshot.docs.some((d) => d.id === 'hafta-1' && (d.data() as any)?.title?.includes('Brisk Teaching'));
      const hasWeek2Magic = snapshot.docs.some((d) => d.id === 'hafta-2' && (d.data() as any)?.title?.includes('MagicSchool'));
      const hasWeek3Consensus = snapshot.docs.some((d) => d.id === 'hafta-3' && (d.data() as any)?.title?.includes('Consensus'));
      const hasTopic = snapshot.docs.some((d) => Boolean((d.data() as any)?.topic));
      const hasAppChain = snapshot.docs.some((d) => Boolean((d.data() as any)?.appChain));
      if (snapshot.empty || snapshot.docs.length < 16 || !hasWeek16 || !hasWeek1Brisk || !hasWeek2Magic || !hasWeek3Consensus || !hasTopic || !hasAppChain) {
        console.log('Firestore curriculum outdated or not matching 16-week PDF, reseeding 16-week PDF curriculum...');
        await seedCurriculum(initialFallback);
        onData(initialFallback);
      } else {
        const changedWeeks: WeekSession[] = [];
        const fallbackMap = new Map(initialFallback.map((w) => [w.id, w]));
        const fallbackWeek4 = fallbackMap.get('hafta-4');
        const gameTypesMaterial = fallbackWeek4?.materials.find((m) => m.url === WEEK4_GAME_TYPES_URL);
        const needsWeeks6To12Reorder =
          !snapshot.docs.some((d) => d.id === 'hafta-6' && (d.data() as any)?.title?.includes('Lumen5')) ||
          !snapshot.docs.some((d) => d.id === 'hafta-7' && (d.data() as any)?.title?.includes('Tinkercad')) ||
          !snapshot.docs.some((d) => d.id === 'hafta-8' && (d.data() as any)?.title?.includes('Seslendirme')) ||
          !snapshot.docs.some((d) => d.id === 'hafta-11' && (d.data() as any)?.title?.includes('Google AI Studio')) ||
          !snapshot.docs.some((d) => d.id === 'hafta-12' && (d.data() as any)?.title?.includes('GitHub'));

        const loadedWeeks = snapshot.docs.map((d) => {
          const raw = d.data() as WeekSession;
          if (needsWeeks6To12Reorder && REORDERED_WEEK_IDS.has(d.id)) {
            const replacement = fallbackMap.get(d.id);
            if (replacement) {
              if (!hasMigratedWeeks6To12Order) {
                changedWeeks.push(replacement);
              }
              return replacement;
            }
          }
          if (
            d.id === 'hafta-16' &&
            needsWeeks6To12Reorder &&
            raw.samplePrompt?.includes('(Hafta 5-7)')
          ) {
            const replacement16 = fallbackMap.get('hafta-16');
            if (replacement16) {
              const updated16: WeekSession = {
                ...raw,
                samplePrompt: replacement16.samplePrompt,
              };
              if (!hasMigratedWeeks6To12Order) {
                changedWeeks.push(updated16);
              }
              return updated16;
            }
          }
          if (
            d.id === 'hafta-4' &&
            fallbackWeek4?.posterDetails &&
            (!raw.posterImageUrl || !raw.posterDetails)
          ) {
            if (!hasMigratedWeek4Poster) {
              hasMigratedWeek4Poster = true;
              changedWeeks.push(fallbackWeek4);
            }
            return fallbackWeek4;
          }
          if (d.id === 'hafta-4') {
            const existingMaterials = raw.materials || [];
            let nextMaterials = existingMaterials.filter(
              (m) => !REMOVED_WEEK4_MATERIAL_TITLES.has(m.title)
            );
            let materialsChanged = nextMaterials.length !== existingMaterials.length;

            if (
              gameTypesMaterial &&
              !nextMaterials.some((m) => m.url === WEEK4_GAME_TYPES_URL)
            ) {
              nextMaterials = [
                ...nextMaterials.slice(0, 1),
                gameTypesMaterial,
                ...nextMaterials.slice(1),
              ];
              materialsChanged = true;
            }

            if (materialsChanged) {
              const updatedWeek4: WeekSession = {
                ...raw,
                materials: nextMaterials,
              };
              if (!hasMigratedWeek4Materials) {
                hasMigratedWeek4Materials = true;
                changedWeeks.push(updatedWeek4);
              }
              return updatedWeek4;
            }
          }
          if (d.id === 'hafta-5') {
            let week5Changed = false;
            const nextKeyTools = (raw.keyTools || []).map((t) => {
              if (
                (t.name === '200+ Görsel Kod Arşivi' || t.url === '#visual-codes') &&
                t.url !== WEEK5_VISUAL_CODES_URL
              ) {
                week5Changed = true;
                return { ...t, url: WEEK5_VISUAL_CODES_URL };
              }
              return t;
            });
            const nextMaterials = (raw.materials || []).map((m) => {
              if (
                m.title === '200+ Eğitim Görsel Kod Sözlüğü (TR-EN)' &&
                m.url !== WEEK5_VISUAL_CODES_URL
              ) {
                week5Changed = true;
                return { ...m, url: WEEK5_VISUAL_CODES_URL };
              }
              return m;
            });
            if (week5Changed) {
              const updatedWeek5: WeekSession = {
                ...raw,
                keyTools: nextKeyTools,
                materials: nextMaterials,
              };
              if (!hasMigratedWeek5VisualCodes) {
                hasMigratedWeek5VisualCodes = true;
                changedWeeks.push(updatedWeek5);
              }
              return updatedWeek5;
            }
          }
          if (d.id === 'hafta-6') {
            let week6Changed = false;
            let nextAppChain = raw.appChain;
            if (raw.appChain && raw.appChain.includes('ChatGPT/Claude')) {
              nextAppChain = WEEK6_APP_CHAIN;
              week6Changed = true;
            }
            const nextKeyTools = (raw.keyTools || []).map((t) => {
              if (t.name === 'Padlet AI' && t.url !== WEEK6_PADLET_URL) {
                week6Changed = true;
                return { ...t, url: WEEK6_PADLET_URL };
              }
              if (
                t.name === 'ChatGPT / Claude' ||
                t.name === 'ChatGPT/Claude' ||
                (t.url === 'https://chatgpt.com' && t.name.toLowerCase().includes('chatgpt'))
              ) {
                week6Changed = true;
                return WEEK6_MAGICSCHOOL_TOOL;
              }
              return t;
            });
            if (week6Changed) {
              const updatedWeek6: WeekSession = {
                ...raw,
                appChain: nextAppChain,
                keyTools: nextKeyTools,
              };
              if (!hasMigratedWeek6Tools) {
                hasMigratedWeek6Tools = true;
                changedWeeks.push(updatedWeek6);
              }
              return updatedWeek6;
            }
          }
          const migrated = migrateNotebookLMInData(raw);
          if (migrated.changed) {
            changedWeeks.push(migrated.data);
          }
          return migrated.data;
        });
        if (needsWeeks6To12Reorder && !hasMigratedWeeks6To12Order) {
          hasMigratedWeeks6To12Order = true;
        }
        // Sort by weekNumber
        loadedWeeks.sort((a, b) => a.weekNumber - b.weekNumber);
        onData(loadedWeeks);

        if (changedWeeks.length > 0) {
          seedCurriculum(changedWeeks).catch((err) => {
            console.error('Failed to sync updated curriculum weeks in Firestore:', err);
          });
        }
      }
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, CURRICULUM_COLLECTION);
      onData(initialFallback);
    }
  );

  return unsubscribe;
}

function sanitizeWeekData(week: WeekSession): Record<string, any> {
  const result: Record<string, any> = {
    id: week.id,
    weekNumber: week.weekNumber,
    title: week.title,
    duration: week.duration || '',
    category: week.category || 'temel',
    summary: week.summary || '',
    topic: week.topic || '',
    appChain: week.appChain || '',
    learningOutcomes: week.learningOutcomes || [],
    sessionFlow: (week.sessionFlow || []).map((sf) => ({
      minuteRange: sf.minuteRange || '',
      activity: sf.activity || '',
      description: sf.description || '',
    })),
    keyTools: (week.keyTools || []).map((kt) => ({
      name: kt.name || '',
      url: kt.url || '',
      purpose: kt.purpose || '',
    })),
    practicalExercise: week.practicalExercise || '',
    samplePrompt: week.samplePrompt || '',
    materials: (week.materials || []).map((m) => ({
      title: m.title || '',
      type: m.type || 'belge',
      url: m.url || '',
    })),
    notes: week.notes || '',
    customAdded: Boolean(week.customAdded),
    unitName: week.unitName || '',
    targetOutput: week.targetOutput || '',
    isWorkshop: Boolean(week.isWorkshop),
    appCardId: week.appCardId || '',
  };

  if (week.newToolOfTheWeek) {
    result.newToolOfTheWeek = {
      name: week.newToolOfTheWeek.name || '',
      url: week.newToolOfTheWeek.url || '',
      tagline: week.newToolOfTheWeek.tagline || ''
    };
  }

  if (week.posterImageUrl) {
    result.posterImageUrl = week.posterImageUrl;
  }

  if (week.posterDetails) {
    result.posterDetails = {
      eyebrow: week.posterDetails.eyebrow || '',
      headline: week.posterDetails.headline || '',
      tagline: week.posterDetails.tagline || '',
      subtitle: week.posterDetails.subtitle || '',
      websiteLabel: week.posterDetails.websiteLabel || '',
      websiteUrl: week.posterDetails.websiteUrl || '',
      columns: (week.posterDetails.columns || []).map((col) => {
        const cleanCol: Record<string, any> = {
          number: col.number,
          title: col.title || '',
          intro: col.intro || '',
          cards: (col.cards || []).map((c) => ({
            label: c.label || '',
            prompt: c.prompt || '',
          })),
        };
        if (col.steps && col.steps.length > 0) {
          cleanCol.steps = col.steps;
        }
        if (col.calloutNote) {
          cleanCol.calloutNote = col.calloutNote;
        }
        return cleanCol;
      }),
      revisionTitle: week.posterDetails.revisionTitle || '',
      revisionTips: week.posterDetails.revisionTips || [],
      rulesTitle: week.posterDetails.rulesTitle || '',
      rules: week.posterDetails.rules || [],
      beforeStarting: week.posterDetails.beforeStarting || '',
      freeTierNote: week.posterDetails.freeTierNote || '',
    };
  }

  return result;
}

/**
 * Save or update a single curriculum week in Firestore
 */
export async function saveWeekToFirestore(week: WeekSession): Promise<void> {
  const docRef = doc(db, CURRICULUM_COLLECTION, week.id);
  try {
    const cleanWeek = sanitizeWeekData(week);
    await setDoc(docRef, cleanWeek, { merge: true });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `${CURRICULUM_COLLECTION}/${week.id}`);
    throw error;
  }
}

/**
 * Delete a curriculum week from Firestore
 */
export async function deleteWeekFromFirestore(weekId: string): Promise<void> {
  const docRef = doc(db, CURRICULUM_COLLECTION, weekId);
  try {
    await deleteDoc(docRef);
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `${CURRICULUM_COLLECTION}/${weekId}`);
    throw error;
  }
}

/**
 * Seed all curriculum weeks in batch
 */
export async function seedCurriculum(weeks: WeekSession[]): Promise<void> {
  try {
    const batch = writeBatch(db);
    weeks.forEach((wk) => {
      const docRef = doc(db, CURRICULUM_COLLECTION, wk.id);
      batch.set(docRef, sanitizeWeekData(wk));
    });
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, CURRICULUM_COLLECTION);
  }
}

// ----------------------------------------------------
// LANGUAGE MODELS (Dil Modelleri)
// ----------------------------------------------------

function sanitizeModelData(model: LanguageModelItem): LanguageModelItem {
  return {
    id: model.id,
    name: model.name || '',
    developer: model.developer || '',
    contextWindow: model.contextWindow || '',
    strengths: Array.isArray(model.strengths) ? model.strengths : [],
    educationFit: model.educationFit || '',
    freeTierStatus: model.freeTierStatus || '',
    url: model.url || '',
    bestFor: model.bestFor || '',
    badge: model.badge || '',
  };
}

export function subscribeToModels(
  onData: (models: LanguageModelItem[]) => void,
  initialFallback: LanguageModelItem[]
): () => void {
  const collRef = collection(db, MODELS_COLLECTION);

  const unsubscribe = onSnapshot(
    collRef,
    async (snapshot) => {
      if (snapshot.empty) {
        console.log('Firestore language_models empty, seeding initial models...');
        await seedModels(initialFallback);
        onData(initialFallback);
      } else {
        const changedModels: LanguageModelItem[] = [];
        const loaded = snapshot.docs.map((d) => {
          const migrated = migrateNotebookLMInData(d.data() as LanguageModelItem);
          if (migrated.changed) changedModels.push(migrated.data);
          return migrated.data;
        });
        onData(loaded);
        if (changedModels.length > 0) {
          seedModels(changedModels).catch((err) => {
            console.error('Failed to migrate NotebookLM in models:', err);
          });
        }
      }
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, MODELS_COLLECTION);
      onData(initialFallback);
    }
  );

  return unsubscribe;
}

export async function saveModelToFirestore(model: LanguageModelItem): Promise<void> {
  const docRef = doc(db, MODELS_COLLECTION, model.id);
  try {
    const cleanModel = sanitizeModelData(model);
    await setDoc(docRef, cleanModel, { merge: true });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `${MODELS_COLLECTION}/${model.id}`);
    throw error;
  }
}

export async function deleteModelFromFirestore(modelId: string): Promise<void> {
  const docRef = doc(db, MODELS_COLLECTION, modelId);
  try {
    await deleteDoc(docRef);
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `${MODELS_COLLECTION}/${modelId}`);
    throw error;
  }
}

export async function seedModels(models: LanguageModelItem[]): Promise<void> {
  try {
    const batch = writeBatch(db);
    models.forEach((m) => {
      const docRef = doc(db, MODELS_COLLECTION, m.id);
      batch.set(docRef, sanitizeModelData(m));
    });
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, MODELS_COLLECTION);
  }
}

// ----------------------------------------------------
// AI TOOLS (Öne Çıkan Araçlar)
// ----------------------------------------------------

function sanitizeToolData(tool: AIToolItem): AIToolItem {
  return {
    id: tool.id,
    name: tool.name || '',
    category: tool.category || 'Asistan & Sohbet',
    description: tool.description || '',
    educationUseCase: tool.educationUseCase || '',
    pricing: tool.pricing || 'Ücretsiz',
    url: tool.url || '',
    featured: Boolean(tool.featured),
    tags: Array.isArray(tool.tags) ? tool.tags : [],
  };
}

export function subscribeToTools(
  onData: (tools: AIToolItem[]) => void,
  initialFallback: AIToolItem[]
): () => void {
  const collRef = collection(db, TOOLS_COLLECTION);

  const unsubscribe = onSnapshot(
    collRef,
    async (snapshot) => {
      if (snapshot.empty) {
        console.log('Firestore ai_tools empty, seeding initial tools...');
        await seedTools(initialFallback);
        onData(initialFallback);
      } else {
        const changedTools: AIToolItem[] = [];
        const loaded = snapshot.docs.map((d) => {
          const migrated = migrateNotebookLMInData(d.data() as AIToolItem);
          if (migrated.changed) changedTools.push(migrated.data);
          return migrated.data;
        });
        onData(loaded);
        if (changedTools.length > 0) {
          seedTools(changedTools).catch((err) => {
            console.error('Failed to migrate NotebookLM to Gemini Notebook in tools:', err);
          });
        }
      }
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, TOOLS_COLLECTION);
      onData(initialFallback);
    }
  );

  return unsubscribe;
}

export async function saveToolToFirestore(tool: AIToolItem): Promise<void> {
  const docRef = doc(db, TOOLS_COLLECTION, tool.id);
  try {
    const cleanTool = sanitizeToolData(tool);
    await setDoc(docRef, cleanTool, { merge: true });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `${TOOLS_COLLECTION}/${tool.id}`);
    throw error;
  }
}

export async function deleteToolFromFirestore(toolId: string): Promise<void> {
  const docRef = doc(db, TOOLS_COLLECTION, toolId);
  try {
    await deleteDoc(docRef);
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `${TOOLS_COLLECTION}/${toolId}`);
    throw error;
  }
}

export async function seedTools(tools: AIToolItem[]): Promise<void> {
  try {
    const batch = writeBatch(db);
    tools.forEach((t) => {
      const docRef = doc(db, TOOLS_COLLECTION, t.id);
      batch.set(docRef, sanitizeToolData(t));
    });
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, TOOLS_COLLECTION);
  }
}

// ----------------------------------------------------
// ADDITIONAL RESOURCES (Ek Kaynaklar)
// ----------------------------------------------------

function sanitizeResourceData(res: ResourceItem): ResourceItem {
  return {
    id: res.id,
    title: res.title || '',
    organization: res.organization || '',
    category: res.category || 'Resmi Mevzuat',
    description: res.description || '',
    linkText: res.linkText || 'Dokümanı İncele',
    url: res.url || '',
    fileType: res.fileType || 'PDF',
  };
}

export function subscribeToResources(
  onData: (resources: ResourceItem[]) => void,
  initialFallback: ResourceItem[]
): () => void {
  const collRef = collection(db, RESOURCES_COLLECTION);

  const unsubscribe = onSnapshot(
    collRef,
    async (snapshot) => {
      if (snapshot.empty) {
        console.log('Firestore additional_resources empty, seeding initial resources...');
        await seedResources(initialFallback);
        onData(initialFallback);
      } else {
        const changedResources: ResourceItem[] = [];
        const loaded = snapshot.docs.map((d) => {
          const migrated = migrateNotebookLMInData(d.data() as ResourceItem);
          if (migrated.changed) changedResources.push(migrated.data);
          return migrated.data;
        });
        onData(loaded);
        if (changedResources.length > 0) {
          seedResources(changedResources).catch((err) => {
            console.error('Failed to migrate NotebookLM in resources:', err);
          });
        }
      }
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, RESOURCES_COLLECTION);
      onData(initialFallback);
    }
  );

  return unsubscribe;
}

export async function saveResourceToFirestore(res: ResourceItem): Promise<void> {
  const docRef = doc(db, RESOURCES_COLLECTION, res.id);
  try {
    const cleanRes = sanitizeResourceData(res);
    await setDoc(docRef, cleanRes, { merge: true });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `${RESOURCES_COLLECTION}/${res.id}`);
    throw error;
  }
}

export async function deleteResourceFromFirestore(resourceId: string): Promise<void> {
  const docRef = doc(db, RESOURCES_COLLECTION, resourceId);
  try {
    await deleteDoc(docRef);
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `${RESOURCES_COLLECTION}/${resourceId}`);
    throw error;
  }
}

export async function seedResources(resources: ResourceItem[]): Promise<void> {
  try {
    const batch = writeBatch(db);
    resources.forEach((r) => {
      const docRef = doc(db, RESOURCES_COLLECTION, r.id);
      batch.set(docRef, sanitizeResourceData(r));
    });
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, RESOURCES_COLLECTION);
  }
}

// ----------------------------------------------------
// PROMPT TEMPLATES (Prompt Şablonları & Kütüphanesi)
// ----------------------------------------------------

function sanitizePromptData(prompt: PromptTemplate): PromptTemplate {
  return {
    id: prompt.id,
    title: prompt.title || '',
    branch: prompt.branch || 'Tüm Branşlar',
    gradeLevel: prompt.gradeLevel || 'Tüm Seviyeler',
    goal: prompt.goal || '',
    promptText: prompt.promptText || '',
    recommendedModel: prompt.recommendedModel || 'ChatGPT veya Claude',
  };
}

export function subscribeToPrompts(
  onData: (prompts: PromptTemplate[]) => void,
  initialFallback: PromptTemplate[]
): () => void {
  const collRef = collection(db, PROMPTS_COLLECTION);

  const unsubscribe = onSnapshot(
    collRef,
    async (snapshot) => {
      if (snapshot.empty) {
        console.log('Firestore prompt_templates empty, seeding initial prompts...');
        await seedPrompts(initialFallback);
        onData(initialFallback);
      } else {
        const changedPrompts: PromptTemplate[] = [];
        const loaded = snapshot.docs.map((d) => {
          const migrated = migrateNotebookLMInData(d.data() as PromptTemplate);
          if (migrated.changed) changedPrompts.push(migrated.data);
          return migrated.data;
        });
        onData(loaded);
        if (changedPrompts.length > 0) {
          seedPrompts(changedPrompts).catch((err) => {
            console.error('Failed to migrate NotebookLM in prompts:', err);
          });
        }
      }
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, PROMPTS_COLLECTION);
      onData(initialFallback);
    }
  );

  return unsubscribe;
}

export async function savePromptToFirestore(prompt: PromptTemplate): Promise<void> {
  const docRef = doc(db, PROMPTS_COLLECTION, prompt.id);
  try {
    const cleanPrompt = sanitizePromptData(prompt);
    await setDoc(docRef, cleanPrompt, { merge: true });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `${PROMPTS_COLLECTION}/${prompt.id}`);
    throw error;
  }
}

export async function deletePromptFromFirestore(promptId: string): Promise<void> {
  const docRef = doc(db, PROMPTS_COLLECTION, promptId);
  try {
    await deleteDoc(docRef);
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `${PROMPTS_COLLECTION}/${promptId}`);
    throw error;
  }
}

export async function seedPrompts(prompts: PromptTemplate[]): Promise<void> {
  try {
    const batch = writeBatch(db);
    prompts.forEach((p) => {
      const docRef = doc(db, PROMPTS_COLLECTION, p.id);
      batch.set(docRef, sanitizePromptData(p));
    });
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, PROMPTS_COLLECTION);
  }
}

