import { Store, now } from './persistence/database.js';
import { Journal } from './persistence/journal.js';
import { record, fail, secret, Problem } from './contract.js';
import * as sourceReview from './registry/review.js';
import * as bundle from './reports/bundle.js';
import * as plots from './registry/plots.js';
import * as sources from './registry/sources.js';
import * as schedule from './registry/schedule.js';
import * as intake from './ingest/intake.js';
import { receiptPublic } from './ingest/wire.js';
import * as queue from './ingest/queue.js';
import * as anomalies from './reports/anomalies.js';
import * as coverage from './reports/coverage.js';
import * as publication from './reports/publication.js';
import * as historical from './reports/historical.js';
import * as diagnosis from './reports/diagnosis.js';
import * as receipts from './reports/receipts.js';
import * as comparison from './reports/comparison.js';
import * as quality from './reports/quality.js';
import * as query from './reports/query.js';
import * as integrity from './persistence/integrity.js';
import * as handoff from './audit/handoff.js';

const MUTATE = {
  'add-plot': plots.create, 'close-plot': plots.close, 'add-source': sources.add,
  'rotate-source': sources.rotate, 'retire-source': sources.retire,
  'open-assignment': schedule.open, 'cancel-assignment': schedule.cancel, 'review-anomaly': anomalies.conclude,
  'publish-report': publication.create, 'withdraw-report': publication.withdraw,
  'handoff-open': handoff.open, 'open-handoff': handoff.open,
  'handoff-create': handoff.open, 'create-handoff': handoff.open,
  'handoff-approve': handoff.open, 'approve-handoff': handoff.open,
  'publish-handoff': handoff.open,
  'handoff-supplement': handoff.supplement, 'handoff-late': handoff.supplement,
  'handoff-backfill': handoff.supplement, 'supplement-handoff': handoff.supplement,
  'handoff-add': handoff.supplement, 'handoff-add-receipt': handoff.supplement,
  'handoff-seal': handoff.seal, 'seal-handoff': handoff.seal, 'close-handoff': handoff.seal,
  'handoff-close': handoff.seal,
};
const LOOKUP = {
  plots: plots.list, sources: sources.list, assignments: schedule.list, lane: queue.status,
  packets: queue.history, anomalies: anomalies.list, observations: query.series,
  quality:quality.dashboard,'quality-overview':quality.overview,preview: coverage.preview, reports: publication.list, report: publication.view,
  receipts:receipts.list,'source-timeline':sourceReview.timeline,'evidence-index':diagnosis.evidenceIndex,'compare-reports':comparison.compare,'report-source':comparison.sourceProof,
  handoffs: handoff.list, handoff: handoff.view,
};

export class Center {
  constructor(path, key, clock = () => Math.floor(Date.now() / 1000), create = false) {
    this.store = new Store(path, create);
    this.journal = new Journal(secret(key));
    this.clock = clock;
  }

  close() {
    this.store.close();
  }

  submit(packet) {
    const result=this.store.transaction(db => {
      const at = now(db, this.clock, true);
      intake.sweep(db, at, this.journal);
      db.exec('SAVEPOINT receive');
      try {
        const result=intake.accept(db, at, packet, this.journal);
        db.exec('RELEASE receive');
        return {result};
      } catch(error) {
        db.exec('ROLLBACK TO receive');
        db.exec('RELEASE receive');
        if (!(error instanceof Problem)) throw error;
        return {error};
      }
    });
    if (result.error) throw result.error;
    return result.result;
  }

  operate(action, raw = {}) {
    const update = Object.hasOwn(MUTATE, action) ? MUTATE[action] : null;
    if (update || action === 'sweep') {
      return this.store.transaction(db => {
        const at = now(db, this.clock, true);
        const prior = intake.sweep(db, at, this.journal);
        if (action === 'sweep') {
          record(raw);
          return prior;
        }
        const answer = update(db, at, raw, this.journal);
        intake.sweep(db, at, this.journal);
        return answer;
      });
    }
    return this.store.read(db => {
      if (Object.hasOwn(LOOKUP, action)) return LOOKUP[action](db, raw);
      if (action === 'calendar') return sourceReview.calendar(db,now(db,this.clock),raw);
      if (action === 'report-bundle') return bundle.prepare(db,raw,this.journal);
      if (action === 'handoff-bundle' || action === 'handoff-export' || action === 'handoff-manifest' ||
          action === 'handoff-issue' || action === 'issue-handoff') {
        return handoff.prepareBundle(db,raw,this.journal);
      }
      if (action === 'handoff-supplement-proof') return handoff.supplementProof(db,raw,this.journal);
      if (action === 'handoff-seal-proof') return handoff.sealProof(db,raw);
      if (action === 'historical-report') return historical.review(db,raw,this.journal);
      if (action === 'diagnose') return diagnosis.diagnosis(db,now(db,this.clock),raw,this.journal);
      if (action === 'verify-receipt') return receipts.verify(db,raw,this.journal);
      if (action === 'receipt-key') {
        record(raw);
        return { publicKey: receiptPublic(this.journal.secret) };
      }
      if (action === 'monitor') return query.monitor(db, now(db, this.clock), raw);
      if (action === 'events') return this.journal.list(db, raw);
      if (action === 'statement') {
        record(raw);
        return this.journal.issue(db);
      }
      if (action === 'verify-statement') return this.journal.check(db, raw);
      if (action === 'report-proof') return publication.issue(db, raw, this.journal);
      if (action === 'verify-report') return publication.verify(db, raw, this.journal);
      if (action === 'inspect') {
        record(raw);
        return integrity.inspect(db, this.journal);
      }
      fail('action', '未知本机办理动作');
    });
  }
}
