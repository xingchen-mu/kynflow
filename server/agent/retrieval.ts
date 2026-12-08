const BM25_K1 = 1.2;
const BM25_B = 0.75;

const EN_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'only', 'not',
  'use', 'using', 'make', 'create', 'do', 'to', 'of', 'in', 'on', 'is', 'are',
  'be', 'it', 'as', 'by', 'or', 'an', 'at',
]);

const ZH_STOP_BIGRAMS = new Set([
  '把这', '这个', '那个', '个节', '节点', '点删', '删掉', '删除', '选中', '中的', '的图', '重命', '命名', '名为', '改成',
  '第一', '一版', '最终', '终版', '一下', '帮我', '帮忙', '请帮', '可以', '不要',
  '不能', '需要', '进行', '使用', '通过', '已经', '现在', '目前', '就是', '以及',
  '或者', '如果', '然后', '开始', '完成', '继续', '查看', '读取', '修改', '调整',
  '保存', '取消', '返回', '没有', '不是', '什么', '怎么', '如何', '一个', '一张',
  '一条', '一段', '这些', '那些', '这里', '那里', '自己', '我们', '你们', '他们',
  '它们', '作为', '根据', '关于', '对于', '其中', '之间', '之后', '之前', '时候',
  '地方', '内容', '东西', '问题', '方式', '方法', '情况', '结果', '状态', '信息',
  '要求', '条件', '标准',
]);

/** Tokenizes English words and CJK bigrams while filtering generic syntactic/UI stopwords. */
export function tokenize(text: string): string[] {
  const normalized = text.normalize('NFKC').toLowerCase();
  const tokens: string[] = [];
  for (const match of normalized.matchAll(/[a-z0-9][a-z0-9_-]+/g)) {
    const token = match[0];
    if (!EN_STOPWORDS.has(token)) tokens.push(token);
  }
  for (const match of normalized.matchAll(/[\p{Script=Han}]{2,}/gu)) {
    const run = match[0];
    for (let i = 0; i < run.length - 1; i++) {
      const bigram = run.slice(i, i + 2);
      if (!ZH_STOP_BIGRAMS.has(bigram)) tokens.push(bigram);
    }
  }
  return tokens;
}

export interface RetrievalDoc {
  id: string;
  fields: { tokens: string[]; weight: number }[];
}

export interface Bm25Score {
  score: number;
  matchedTerms: number;
}

/** Computes BM25/IDF scores with field weighting across a small document corpus. */
export function bm25Rank(queryTokens: string[], docs: RetrievalDoc[]): Map<string, Bm25Score> {
  const out = new Map<string, Bm25Score>();
  if (!docs.length) return out;
  const uniqueQuery = [...new Set(queryTokens)];
  if (!uniqueQuery.length) {
    for (const doc of docs) out.set(doc.id, { score: 0, matchedTerms: 0 });
    return out;
  }

  const corpus = docs.map((doc) => {
    const tf = new Map<string, number>();
    let length = 0;
    for (const field of doc.fields) {
      if (field.weight <= 0) continue;
      length += field.weight * field.tokens.length;
      for (const token of field.tokens) {
        tf.set(token, (tf.get(token) ?? 0) + field.weight);
      }
    }
    return { id: doc.id, tf, length };
  });

  const avgdl = corpus.reduce((sum, doc) => sum + doc.length, 0) / corpus.length || 1;
  const df = new Map<string, number>();
  for (const token of uniqueQuery) {
    let seen = 0;
    for (const doc of corpus) if (doc.tf.has(token)) seen++;
    df.set(token, seen);
  }

  for (const doc of corpus) {
    let score = 0;
    let matchedTerms = 0;
    for (const token of uniqueQuery) {
      const tf = doc.tf.get(token);
      if (!tf) continue;
      matchedTerms++;
      const seen = df.get(token) ?? 0;
      const idf = Math.log(1 + (corpus.length - seen + 0.5) / (seen + 0.5));
      score += idf * ((tf * (BM25_K1 + 1)) / (tf + BM25_K1 * (1 - BM25_B + (BM25_B * doc.length) / avgdl)));
    }
    out.set(doc.id, { score, matchedTerms });
  }
  return out;
}
