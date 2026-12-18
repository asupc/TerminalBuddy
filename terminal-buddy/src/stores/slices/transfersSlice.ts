import type { StoreApi } from "zustand";
import type { AppState } from "../appStore";
import type { TransferItem } from "../../types";

const TRANSFER_STORAGE_KEY = "terminalbuddy_transfers";
let _transferSaveTimer: ReturnType<typeof setTimeout> | null = null;
let _pendingTransfersForSave: TransferItem[] | null = null;

function safeWriteTransfers(transfers: TransferItem[]): void {
	try {
		localStorage.setItem(TRANSFER_STORAGE_KEY, JSON.stringify(transfers));
	} catch {
		// 忽略隐私模式或配额不足导致的 localStorage 写入失败
	}
}

function persistTransfers(transfers: TransferItem[], immediately = false) {
	_pendingTransfersForSave = transfers;
	if (immediately) {
		if (_transferSaveTimer) clearTimeout(_transferSaveTimer);
		_transferSaveTimer = null;
		safeWriteTransfers(transfers);
		_pendingTransfersForSave = null;
		return;
	}
	if (_transferSaveTimer) return;
	_transferSaveTimer = setTimeout(() => {
		const pending = _pendingTransfersForSave;
		_transferSaveTimer = null;
		_pendingTransfersForSave = null;
		if (pending) safeWriteTransfers(pending);
	}, 500);
}

export const createTransfersSlice = (
	set: StoreApi<AppState>["setState"],
): Partial<AppState> => ({
	// Server stats
	serverStats: null,
	setServerStats: (stats) => set({ serverStats: stats }),

	// Transfer state
	transfers: (() => {
		try {
			const saved = localStorage.getItem(TRANSFER_STORAGE_KEY);
			if (!saved) return [];
			const items = JSON.parse(saved);
			if (!Array.isArray(items)) return [];
			return (items as TransferItem[]).map((t) => (t.status === "active" ? { ...t, status: "failed" as const, error: "应用重启" } : t));
		} catch {
			return [];
		}
	})(),
	addTransfer: (item) => {
		let nextTransfers: TransferItem[] | null = null;
		set((state) => {
			nextTransfers = [...state.transfers, item];
			return { transfers: nextTransfers };
		});
		if (nextTransfers) persistTransfers(nextTransfers, true);
	},
	updateTransferProgress: (id, transferred, total, percent) => {
		let nextTransfers: TransferItem[] | null = null;
		set((state) => {
			nextTransfers = state.transfers.map((t) => (t.id === id ? { ...t, transferred, total, percent } : t));
			return { transfers: nextTransfers };
		});
		if (nextTransfers) persistTransfers(nextTransfers);
	},
	completeTransfer: (id) => {
		let nextTransfers: TransferItem[] | null = null;
		set((state) => {
			nextTransfers = state.transfers.map((t) => (t.id === id ? { ...t, status: "completed" as const, percent: 100 } : t));
			return { transfers: nextTransfers };
		});
		if (nextTransfers) persistTransfers(nextTransfers, true);
	},
	failTransfer: (id, error) => {
		let nextTransfers: TransferItem[] | null = null;
		set((state) => {
			nextTransfers = state.transfers.map((t) => (t.id === id ? { ...t, status: "failed" as const, error } : t));
			return { transfers: nextTransfers };
		});
		if (nextTransfers) persistTransfers(nextTransfers, true);
	},
	removeTransfer: (id) => {
		let nextTransfers: TransferItem[] | null = null;
		set((state) => {
			nextTransfers = state.transfers.filter((t) => t.id !== id);
			return { transfers: nextTransfers };
		});
		if (nextTransfers) persistTransfers(nextTransfers, true);
	},
	clearCompletedTransfers: (terminalId) => {
		let nextTransfers: TransferItem[] | null = null;
		set((state) => {
			nextTransfers = state.transfers.filter((t) => t.terminalId !== terminalId || t.status !== "completed");
			return { transfers: nextTransfers };
		});
		if (nextTransfers) persistTransfers(nextTransfers, true);
	},
	clearCompletedTransfersByProfile: (profileId) => {
		let nextTransfers: TransferItem[] | null = null;
		set((state) => {
			nextTransfers = state.transfers.filter((t) => t.profileId !== profileId || t.status !== "completed");
			return { transfers: nextTransfers };
		});
		if (nextTransfers) persistTransfers(nextTransfers, true);
	},
});
