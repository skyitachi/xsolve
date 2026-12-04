// 请求/会话上下文：让日志与 span 自动带上「谁、在哪个会话、哪一轮」的关联键。
//
// 用 AsyncLocalStorage 在异步调用链里隐式传递，避免把 requestId / sessionId
// 一路手写在每个函数签名上（这个仓库有 130+ 处 console.*，手写必然漏）。
//
// 设计取舍：
//   - store 是一个**可变对象**，setContext() 就地合并字段：中间件在后面才补
//     sessionId / turnId，而不需要重新 run 一层 ALS（重跑会切断已有 span 的父子关系）。
//   - withFields() 才用 run() 派生新 store，用于「只在子作用域里加字段」的场景。

import { AsyncLocalStorage } from 'node:async_hooks';

const als = new AsyncLocalStorage();

/** 当前上下文（没有上下文时返回空对象，永不为 null，避免到处判空） */
export function ctx() {
  return als.getStore() || EMPTY;
}

const EMPTY = Object.freeze({});

/** 在给定上下文里执行 fn（同步或异步都支持，异步返回 Promise） */
export function runWithContext(context, fn) {
  return als.run({ ...context }, fn);
}

/** 派生一个加了字段的子上下文，只在 fn 作用域内可见 */
export function withFields(fields, fn) {
  const parent = als.getStore();
  if (!parent) return fn();
  return als.run({ ...parent, ...fields }, fn);
}

/**
 * 就地合并字段到当前上下文（当前没有上下文时静默忽略）。
 * 返回当前上下文本身，方便链式取值。
 */
export function setContext(fields) {
  const store = als.getStore();
  if (!store) return EMPTY;
  Object.assign(store, fields);
  return store;
}

/** 读取单个字段 */
export function ctxGet(key) {
  const store = als.getStore();
  return store ? store[key] : undefined;
}

/** 是否处于某个上下文里（埋点用来决定是否建 span） */
export function hasContext() {
  return !!als.getStore();
}
