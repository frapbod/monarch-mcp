import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler } from '@modelcontextprotocol/server';

import { createServer } from '../src/server.js';
import { FileChangeStore } from '../src/changes.js';
import type { MonarchAccess, MonarchClient } from '../src/session.js';

const account = {
  id: 'account-123',
  displayName: 'Checking',
  mask: '1234',
  currentBalance: 2500,
  displayBalance: 2500,
  availableBalance: 2100,
  canUseAvailableBalance: true,
  useAvailableBalance: false,
  type: { name: 'depository', display: 'Depository' },
  subtype: { name: 'checking', display: 'Checking' },
  institution: { id: 'institution-1', name: 'Bank' },
  credential: {
    id: 'credential-1',
    updateRequired: false,
    institution: { status: 'healthy' },
  },
  displayLastUpdatedAt: '2026-09-01T12:00:00Z',
  includeInNetWorth: true,
  isHidden: false,
  hideFromList: false,
  isManual: false,
};

const transaction = {
  id: 'transaction-123',
  date: '2026-09-01',
  amount: -42.5,
  merchant: { id: 'merchant-1', name: 'Store' },
  category: { id: 'category-1', name: 'Shopping' },
  account: { id: 'account-123', displayName: 'Checking' },
  notes: 'example',
  pending: false,
  needsReview: false,
  reviewStatus: 'reviewed',
  hideFromReports: false,
  isRecurring: false,
  isSplitTransaction: false,
  tags: [{ id: 'tag-1', name: 'Home' }],
};

const uploadedBalanceHistory: Array<{ accountId: string; csvContent: string }> = [];

const fakeClient = {
  getAccounts: async () => ({ accounts: [account], householdPreferences: { id: 'household-1' } }),
  getTransactionsSummary: async () => ({
    aggregates: [
      {
        summary: {
          avg: 42.5,
          count: 1,
          max: 42.5,
          maxExpense: 42.5,
          sum: 42.5,
          sumIncome: 0,
          sumExpense: 42.5,
          first: '2026-09-01',
          last: '2026-09-01',
        },
      },
    ],
  }),
  getTransactions: async () => ({
    allTransactions: { totalCount: 101, results: [transaction] },
    transactionRules: [],
  }),
  uploadAccountBalanceHistory: async (accountId: string, csvContent: string) => {
    uploadedBalanceHistory.push({ accountId, csvContent });
  },
} as unknown as MonarchClient;

const access: MonarchAccess = {
  read: async (operation) => operation(fakeClient),
  write: async (operation) => operation(fakeClient),
};

async function withClient(
  callback: (client: Client) => Promise<void>,
  mode: 'auto' | 'legacy' = 'auto',
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'monarch-mcp-server-'));
  const handler = createMcpHandler(() => createServer(access, new FileChangeStore(directory)));
  const transport = new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  });
  const client = new Client(
    { name: 'monarch-mcp-test', version: '1.0.0' },
    { versionNegotiation: { mode } },
  );
  await client.connect(transport);
  try {
    await callback(client);
  } finally {
    await client.close();
    await handler.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

test('serves the complete tool surface over legacy MCP', async () => {
  await withClient(async (client) => {
    assert.equal(client.getProtocolEra(), 'legacy');
    assert.equal((await client.listTools()).tools.length, 46);
    const result = await client.callTool({
      name: 'get_accounts',
      arguments: { detail: 'compact' },
    });
    assert.ok(result.structuredContent);
  }, 'legacy');
});

test('advertises a complete, accurately annotated tool surface over modern MCP', async () => {
  await withClient(async (client) => {
    assert.equal(client.getProtocolEra(), 'modern');
    assert.match(client.getInstructions() ?? '', /durable local change_id/);
    const { tools, ttlMs, cacheScope } = await client.listTools();
    assert.equal(ttlMs, 3_600_000);
    assert.equal(cacheScope, 'private');
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [
      'bulk_update_transactions',
      'create_manual_account',
      'create_transaction',
      'create_transaction_category',
      'create_transaction_rule',
      'create_transaction_tag',
      'delete_account',
      'delete_transaction',
      'delete_transaction_category',
      'delete_transaction_rule',
      'delete_transaction_tag',
      'get_account_history',
      'get_account_holdings',
      'get_account_snapshots_by_type',
      'get_account_type_options',
      'get_accounts',
      'get_budgets',
      'get_cashflow',
      'get_cashflow_summary',
      'get_change_history',
      'get_goals',
      'get_institutions',
      'get_net_worth_history',
      'get_recent_account_balances',
      'get_recurring_transactions',
      'get_refresh_status',
      'get_subscription',
      'get_transaction',
      'get_transaction_categories',
      'get_transaction_category_groups',
      'get_transaction_rules',
      'get_transaction_splits',
      'get_transaction_tags',
      'get_transactions',
      'get_transactions_summary',
      'preview_transaction_rule',
      'refresh_accounts',
      'set_budget_amount',
      'set_transaction_splits',
      'set_transaction_tags',
      'undo_change',
      'update_account',
      'update_recurring_merchant',
      'update_transaction',
      'update_transaction_rule',
      'upload_account_balance_history',
    ]);

    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    assert.equal(byName.get('get_accounts')?.annotations?.readOnlyHint, true);
    const readOnly = tools
      .filter((tool) => tool.annotations?.readOnlyHint)
      .map((tool) => tool.name);
    const additive = tools
      .filter((tool) => !tool.annotations?.readOnlyHint && !tool.annotations?.destructiveHint)
      .map((tool) => tool.name)
      .sort();
    const destructive = tools
      .filter((tool) => tool.annotations?.destructiveHint)
      .map((tool) => tool.name)
      .sort();
    assert.equal(readOnly.length, 25);
    assert.deepEqual(additive, [
      'create_manual_account',
      'create_transaction',
      'create_transaction_category',
      'create_transaction_rule',
      'create_transaction_tag',
      'refresh_accounts',
    ]);
    assert.deepEqual(destructive, [
      'bulk_update_transactions',
      'delete_account',
      'delete_transaction',
      'delete_transaction_category',
      'delete_transaction_rule',
      'delete_transaction_tag',
      'set_budget_amount',
      'set_transaction_splits',
      'set_transaction_tags',
      'undo_change',
      'update_account',
      'update_recurring_merchant',
      'update_transaction',
      'update_transaction_rule',
      'upload_account_balance_history',
    ]);
    assert.deepEqual(
      tools
        .filter((tool) => tool.annotations?.idempotentHint === false)
        .map((tool) => tool.name)
        .sort(),
      [
        'create_manual_account',
        'create_transaction',
        'create_transaction_category',
        'create_transaction_rule',
        'create_transaction_tag',
      ],
    );
    assert.ok(tools.every((tool) => tool.annotations?.openWorldHint));
    assert.ok(byName.get('get_transactions')?.outputSchema);
  });
});

test('compact account results distinguish reported balances and institution metadata', async () => {
  await withClient(async (client) => {
    const result = await client.callTool({
      name: 'get_accounts',
      arguments: { detail: 'compact' },
    });
    assert.equal(result.isError, undefined);
    const output = result.structuredContent as {
      data: { accounts: Array<Record<string, unknown>>; balance_context: Record<string, unknown> };
    };
    assert.match(JSON.stringify(result.content), /Found 1 Monarch accounts/);
    assert.match(JSON.stringify(result.content), /Bank freshness is not verified/);
    assert.doesNotMatch(JSON.stringify(result.content), /account-123/);
    assert.equal(output.data.accounts[0]?.id, 'account-123');
    assert.equal(output.data.accounts[0]?.current_balance, 2500);
    assert.equal(output.data.accounts[0]?.available_balance, 2100);
    assert.equal(output.data.accounts[0]?.available_balance_supported, true);
    assert.equal(output.data.accounts[0]?.use_available_balance, false);
    assert.equal(output.data.accounts[0]?.institution_status, 'healthy');
    assert.equal(output.data.accounts[0]?.monarch_last_updated_at, '2026-09-01T12:00:00Z');
    assert.equal(output.data.accounts[0]?.balance, undefined);
    assert.equal(output.data.accounts[0]?.connection_status, undefined);
    assert.equal(output.data.accounts[0]?.last_updated_at, undefined);
    assert.deepEqual(output.data.balance_context, {
      source: 'monarch',
      pending_transactions_included: 'unknown',
      bank_freshness: 'unverified',
    });
  });
});

test('full account results preserve upstream fields and still disclose balance limits', async () => {
  await withClient(async (client) => {
    const result = await client.callTool({ name: 'get_accounts', arguments: { detail: 'full' } });
    const output = result.structuredContent as {
      data: { accounts: unknown[]; balance_context: Record<string, unknown> };
    };
    assert.deepEqual(output.data.accounts, [account]);
    assert.equal(output.data.balance_context.available_balance_provided, undefined);
    assert.equal(output.data.balance_context.bank_freshness, 'unverified');
  });
});

test('transaction pagination is explicit and compact results retain relational IDs', async () => {
  await withClient(async (client) => {
    const result = await client.callTool({
      name: 'get_transactions',
      arguments: { limit: 25, offset: 50, detail: 'compact' },
    });
    const output = result.structuredContent as {
      data: { transactions: Array<Record<string, unknown>> };
      meta: { page: { next_offset: number } };
    };
    assert.equal(output.data.transactions[0]?.id, 'transaction-123');
    assert.deepEqual(output.data.transactions[0]?.account, {
      id: 'account-123',
      name: 'Checking',
    });
    assert.deepEqual(output.data.transactions[0]?.category, {
      id: 'category-1',
      name: 'Shopping',
    });
    assert.equal(output.meta.page.next_offset, 51);
  });
});

test('returns the upstream transaction summary without projection loss', async () => {
  await withClient(async (client) => {
    const result = await client.callTool({ name: 'get_transactions_summary', arguments: {} });
    const output = result.structuredContent as {
      data: { summary: { count: number; first: string } };
    };
    assert.equal(output.data.summary.count, 1);
    assert.equal(output.data.summary.first, '2026-09-01');
  });
});

test('maps account balance history uploads exactly once', async () => {
  uploadedBalanceHistory.length = 0;
  await withClient(async (client) => {
    const csvContent = 'Date,Amount\n2026-09-01,2500';
    const result = await client.callTool({
      name: 'upload_account_balance_history',
      arguments: { account_id: 'account-123', csv_content: csvContent },
    });
    const output = result.structuredContent as {
      data: { account_id: string; uploaded: boolean; change_id: string };
    };
    assert.deepEqual(uploadedBalanceHistory, [{ accountId: 'account-123', csvContent }]);
    assert.equal(output.data.account_id, 'account-123');
    assert.equal(output.data.uploaded, true);
    assert.match(output.data.change_id, /^chg_/);
  });
});

test('rejects incomplete date ranges before calling Monarch', async () => {
  await withClient(async (client) => {
    const result = await client.callTool({
      name: 'get_transactions',
      arguments: { start_date: '2026-09-01' },
    });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /both start_date and end_date/);
  });
});
