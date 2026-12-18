import React, { useEffect, useMemo, useRef, useState } from "react";
import { List, type RowComponentProps } from "react-window";
import { useShallow } from "zustand/react/shallow";
import { Search, X, Filter, ChevronDown } from "lucide-react";
import { cn } from "../lib/utils";
import { useStore } from "../store/useStore";
import { Product } from "../types";
import { normalizeSemanticText } from "../utils/textUtils";
import { VoiceCommandButton } from "./VoiceCommandButton";
import { matchVoiceProducts, parseVoiceCommand } from "../utils/voiceCommands";
import { getDevicePerformanceTier } from "../utils/devicePerformance";

type POSCatalogProps = {
  baseCurrencySymbol: string;
  currentUserRole?: string;
  showMobileCart: boolean;
  onSelectConfiguredProduct: (product: Product) => void;
  onOutOfStock: () => void;
};

const ROW_HEIGHT = 190;
const GAP = 8;
const MIN_CARD_WIDTH = 130;

function formatMoneyStatic(amount: number, baseCurrencySymbol: string) {
  const isCup = ["CUP", "MN", "CUC", "₱"].includes(baseCurrencySymbol);
  const decimals = isCup ? 0 : 2;
  return `${baseCurrencySymbol} ${amount.toLocaleString("es-CU", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`;
}

interface ProductRowData {
  products: Product[];
  columnCount: number;
  getProductStock: (id: string) => number;
  onProductClick: (product: Product) => void;
  currentUserRole?: string;
  ultraLowMemory: boolean;
  baseCurrencySymbol: string;
}

function ProductRow({ ariaAttributes, index, style, products, columnCount, getProductStock, onProductClick, currentUserRole, ultraLowMemory, baseCurrencySymbol }: RowComponentProps<ProductRowData>) {
  const startIndex = index * columnCount;
  const rowProducts = products.slice(startIndex, startIndex + columnCount);
  return (
    <div {...ariaAttributes} style={style} className="flex gap-2 px-2 sm:px-3 lg:px-4">
      {rowProducts.map(product => {
        const stock = getProductStock(product.id);
        return (
          <button
            key={product.id}
            onClick={() => onProductClick(product)}
            className="pos-product-card flex flex-col p-2 rounded-xl border border-base hover:border-indigo-500 hover:shadow-md transition-all active:scale-[0.98] bg-secondary relative overflow-hidden group shadow-2xs text-left"
            style={{ width: `calc((100% - ${(columnCount - 1) * GAP}px) / ${columnCount})` }}
          >
            {currentUserRole === 'admin' && (
              <div className="absolute top-1.5 left-1.5 z-20">
                <span className={cn(
                  "palmyra-pill border tracking-tight",
                  stock > 5 ? "border-[color-mix(in_srgb,var(--success)_40%,transparent)] bg-[color-mix(in_srgb,var(--success)_12%,var(--bg-secondary))] text-[var(--success)]" : stock > 0 ? "border-[color-mix(in_srgb,var(--warning)_40%,transparent)] bg-[color-mix(in_srgb,var(--warning)_12%,var(--bg-secondary))] text-[var(--warning)]" : "border-[color-mix(in_srgb,var(--danger)_40%,transparent)] bg-[color-mix(in_srgb,var(--danger)_12%,var(--bg-secondary))] text-[var(--danger)]"
                )}>
                  {stock} u.
                </span>
              </div>
            )}

            {(product.warrantyDays ?? 0) > 0 && (
              <div className="absolute top-1.5 right-1.5 bg-indigo-600 text-white text-[9px] font-black px-1.5 py-0.5 rounded-md shadow-2xs z-20 uppercase tracking-tight">
                {product.warrantyDays}d Gda
              </div>
            )}

            <div className="w-full h-24 bg-subtle rounded-lg mb-1.5 flex items-center justify-center overflow-hidden relative border border-base">
              {product.image && !ultraLowMemory ? (
                <img
                  src={product.image}
                  alt={product?.name || "Producto"}
                  className="pos-product-image w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                  referrerPolicy="no-referrer"
                  onError={(e) => {
                    e.currentTarget.onerror = null;
                    e.currentTarget.src = '';
                    e.currentTarget.style.display = 'none';
                  }}
                 loading="lazy" decoding="async" />
              ) : (
                <div className={cn("w-full h-full opacity-20 flex items-center justify-center font-black text-muted text-lg", product.color)}>
                  {(product?.name || "PR").substring(0, 2).toUpperCase()}
                </div>
              )}
            </div>

            <div className="w-full space-y-1">
              <p className="font-bold text-primary text-[11px] leading-tight line-clamp-2 h-[2.5em]">{product?.name || "Producto"}</p>
              <div className="flex items-center justify-between gap-1.5 pt-1 border-t border-base">
                <span className="text-[9px] font-mono text-muted uppercase truncate min-w-0 max-w-[45%]">{product.sku || 'S/SKU'}</span>
                <span className="text-indigo-600 dark:text-indigo-400 font-black text-[11px] whitespace-nowrap tabular-nums">
                  {formatMoneyStatic(product.price, baseCurrencySymbol)}
                </span>
              </div>
            </div>
          </button>
        );
      })}
    </div>
  );
}

export const POSCatalog = React.memo(function POSCatalog({
  baseCurrencySymbol,
  currentUserRole,
  showMobileCart,
  onSelectConfiguredProduct,
  onOutOfStock,
}: POSCatalogProps) {
  const { categories, products, inventory, cart, currentBranchId, addToCart, updateCartQty } = useStore(useShallow((state) => ({
    categories: state.categories,
    products: state.products,
    inventory: state.inventory,
    cart: state.cart,
    currentBranchId: state.currentBranchId,
    addToCart: state.addToCart,
    updateCartQty: state.updateCartQty
  })));
  const performanceTier = getDevicePerformanceTier();
  const ultraLowMemory = performanceTier === "ultra";
  const [activeCategoryId, setActiveCategoryId] = useState("Todos");
  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = useState(0);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearchQuery(searchQuery), 200);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(entries => {
      for (const entry of entries) {
        setContainerWidth(entry.contentRect.width);
      }
    });
    ro.observe(el);
    setContainerWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const currentBranchStockMap = useMemo(() => {
    const map = new Map<string, number>();
    (inventory || []).forEach(i => {
      if (i.branchId !== currentBranchId) return;
      const key = i.variantLabel ? `${i.productId}::${i.variantLabel}` : i.productId;
      map.set(i.productId, (map.get(i.productId) || 0) + i.quantity);
      if (i.variantLabel) map.set(key, i.quantity);
    });
    return map;
  }, [inventory, currentBranchId]);

  const productSearchIndex = useMemo(() => {
    const index = new Map<string, { product: Product; name: string; sku: string; barcode: string; id: string }>();
    for (const product of products || []) {
      if (!product?.id) continue;
      index.set(product.id, {
        product,
        name: normalizeSemanticText(product.name),
        sku: normalizeSemanticText(product.sku),
        barcode: normalizeSemanticText(product.barcode),
        id: normalizeSemanticText(product.id),
      });
    }
    return index;
  }, [products]);

  const filteredProducts = useMemo(() => {
    const query = normalizeSemanticText(debouncedSearchQuery);
    const filtered = Array.from(productSearchIndex.values()).filter(entry => {
      const p = entry.product;
      if (!p) return false;
      const normName = entry.name;
      const normSku = entry.sku;
      const normBarcode = entry.barcode;
      const normId = entry.id;
      const isCodeMatch = !!query && (
        normSku === query || normBarcode === query || normId === query ||
        (query.length >= 3 && (normSku.includes(query) || normBarcode.includes(query)))
      );
      if (isCodeMatch) return true;
      if (query && !(normName.includes(query) || normSku.includes(query) || normBarcode.includes(query))) return false;
      if (activeCategoryId !== "Todos" && p.categoryId !== activeCategoryId) return false;
      if (query) return true;
      return (currentBranchStockMap.get(p.id) || 0) > 0;
    });
    const uniqueMap = new Map<string, Product>();
    filtered.forEach(entry => { const p = entry.product; if (p?.id && !uniqueMap.has(p.id)) uniqueMap.set(p.id, p); });
    return Array.from(uniqueMap.values()).sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  }, [productSearchIndex, debouncedSearchQuery, activeCategoryId, currentBranchStockMap]);

  const columnCount = containerWidth > 0 ? Math.max(2, Math.floor((containerWidth + GAP) / (MIN_CARD_WIDTH + GAP))) : 2;
  const rowCount = Math.ceil(filteredProducts.length / columnCount);

  const getProductStock = (productId: string) => currentBranchStockMap.get(productId) || 0;

  const handleVoiceCommand = (spokenText: string) => {
    const command = parseVoiceCommand(spokenText);
    if (command.action === "search") {
      setSearchQuery(command.query);
      return;
    }
    if (command.action === "clear") {
      setSearchQuery("");
      return;
    }

    const matches = matchVoiceProducts(products || [], command.query, 5, command.price);
    if (!matches.length) {
      setSearchQuery(command.query);
      return;
    }

    const pricedMatches = command.price !== undefined
      ? matches.filter(product => Math.abs(Number(product.price) - command.price!) < 0.0001)
      : matches;
    const candidates = pricedMatches.length ? pricedMatches : matches;
    const first = candidates[0];
    const normalizedQuery = normalizeSemanticText(command.query);
    const exact = [first.name, first.sku, first.barcode, first.id]
      .map(value => normalizeSemanticText(value || ""))
      .includes(normalizedQuery);

    if (!exact && candidates.length > 1) {
      setSearchQuery(command.query);
      return;
    }

    const stock = getProductStock(first.id);
    if (stock <= 0) {
      onOutOfStock();
      return;
    }

    if (command.action === "add") {
      const needsConfig = first.hasSerial || !!first.availableSizes?.length || !!first.availableColors?.length;
      if (needsConfig) {
        onSelectConfiguredProduct(first);
        return;
      }
      const quantity = Math.min(command.quantity, stock);
      addToCart(first, undefined, undefined, quantity);
      return;
    }

    const cartMatch = cart.find(item => item.product?.id === first.id);
    if (cartMatch && (command.action === "remove" || command.action === "decrease" || command.action === "increase")) {
      const delta = command.action === "increase"
        ? command.quantity
        : -command.quantity;
      updateCartQty(cartMatch.id, delta);
      setSearchQuery("");
      return;
    }

    setSearchQuery(command.query);
  };

  const handleProductClick = (product: Product) => {
    if (getProductStock(product.id) <= 0) {
      onOutOfStock();
      return;
    }
    const needsConfig = product.hasSerial || !!product.availableSizes?.length || !!product.availableColors?.length;
    if (needsConfig) onSelectConfiguredProduct(product);
    else addToCart(product);
  };

  return (
    <main className={cn(
      "flex-1 flex flex-col min-h-0 bg-white shadow-xs overflow-hidden",
      showMobileCart ? "hidden md:flex" : "flex"
    )}>

{/* Header Sub-bar: Search & Categories */}
<div className="p-2 sm:p-2.5 border-b border-slate-200/80 bg-white sticky top-0 z-30 shadow-sm">
  <div className="flex flex-col sm:flex-row items-center gap-2">
    <div className="w-full sm:w-56 relative group">
      <div className="absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none text-slate-400 group-focus-within:text-indigo-500 transition-colors">
        <Filter className="w-3.5 h-3.5" />
      </div>
      <select
        value={activeCategoryId}
        onChange={(e) => setActiveCategoryId(e.target.value)}
        aria-label="Filtrar por categoría"
        className="w-full pl-9 pr-8 py-2.5 bg-slate-50 border border-slate-200 rounded-lg text-[11px] font-black uppercase tracking-[0.06em] outline-none focus:ring-4 focus:ring-indigo-500/10 focus:border-indigo-500 transition-all appearance-none cursor-pointer shadow-sm"
      >
        <option value="Todos">Todas las Categorías</option>
        {categories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select>
      <div className="absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none text-slate-400">
        <ChevronDown className="w-3.5 h-3.5" />
      </div>
    </div>

    <div className="relative flex-1 w-full">
      <Search className="absolute left-4 top-1/2 -translate-y-1/2 text-slate-400 w-3.5 h-3.5" />
      <input
        type="text"
        value={searchQuery}
        onChange={(e) => setSearchQuery(e.target.value)}
        placeholder="Busca productos por nombre, SKU o código de barras..."
        aria-label="Buscar producto"
        className="w-full pl-10 pr-9 py-2.5 bg-slate-50 border border-slate-200 rounded-xl focus:ring-2 focus:ring-indigo-500/10 focus:border-indigo-500 outline-none transition-colors text-[12px] font-bold text-slate-900 placeholder:text-slate-400 shadow-sm"
      />
      {searchQuery && (
        <button
          type="button"
          onClick={() => setSearchQuery("")}
          className="absolute right-3 top-1/2 -translate-y-1/2 p-2 text-slate-400 hover:text-rose-500 rounded-lg hover:bg-rose-50 transition-all"
          title="Limpiar búsqueda"
          aria-label="Limpiar búsqueda"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      )}
    </div>
  </div>
</div>

    <div className="px-3 pb-2 flex items-center justify-end gap-2">
      <span className="text-[10px] font-bold text-slate-400">Di: "agrega 15 tenis"</span>
      <VoiceCommandButton onCommand={handleVoiceCommand} />
    </div>

{/* Product Grid (virtualized) */}
<div ref={containerRef} className="flex-1 min-h-0 bg-primary">
  {containerWidth > 0 && rowCount > 0 && (
    <List
      rowComponent={ProductRow}
      rowCount={rowCount}
      rowHeight={ROW_HEIGHT}
      rowProps={{
        products: filteredProducts,
        columnCount,
        getProductStock,
        onProductClick: handleProductClick,
        currentUserRole,
        ultraLowMemory,
        baseCurrencySymbol,
      }}
      overscanCount={5}
      defaultHeight={600}
      style={{ height: '100%' }}
    />
  )}
  {filteredProducts.length === 0 && (
    <div className="flex items-center justify-center h-full text-muted text-[11px] font-bold uppercase">
      Sin productos para mostrar
    </div>
  )}
</div>

    </main>
  );
});
