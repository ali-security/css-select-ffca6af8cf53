import { attributeRules } from "./attributes.js";
import { compilePseudoSelector } from "./pseudo-selectors/index.js";
import type {
    Adapter,
    CompiledQuery,
    InternalOptions,
    InternalSelector,
    CompileToken,
} from "./types.js";
import { SelectorType } from "css-what";

function getElementParent<Node, ElementNode extends Node>(
    node: ElementNode,
    adapter: Adapter<Node, ElementNode>
): ElementNode | null {
    const parent = adapter.getParent(node);
    if (parent && adapter.isTag(parent)) {
        return parent;
    }
    return null;
}

/**
 * Whether a node can be used as a `WeakMap` key. Adapters may use primitives
 * as nodes, which can't.
 */
function isObject(node: unknown): node is object {
    return typeof node === "object" && node !== null;
}

/**
 * Whether the length or any entry of `context` differs from `snapshot`.
 */
function hasContextChanged<Node>(snapshot: Node[], context: Node[]): boolean {
    if (snapshot.length !== context.length) return true;

    for (let i = 0; i < context.length; i++) {
        if (snapshot[i] !== context[i]) return true;
    }

    return false;
}

/*
 * All available rules
 */

/**
 * @param hasExpensiveSubselector Whether the selector so far (the part `next`
 * matches) contains an expensive subselector, eg. `:has`.
 * @param hasTraversal Whether the selector so far contains a traversal.
 * @param isContextDependent Whether the selector may read the query context.
 */
export function compileGeneralSelector<Node, ElementNode extends Node>(
    next: CompiledQuery<ElementNode>,
    selector: InternalSelector,
    options: InternalOptions<Node, ElementNode>,
    context: Node[] | undefined,
    compileToken: CompileToken<Node, ElementNode>,
    hasExpensiveSubselector = false,
    hasTraversal = false,
    isContextDependent = false
): CompiledQuery<ElementNode> {
    const { adapter, equals } = options;

    switch (selector.type) {
        case SelectorType.PseudoElement: {
            throw new Error("Pseudo-elements are not supported by css-select");
        }
        case SelectorType.ColumnCombinator: {
            throw new Error(
                "Column combinators are not yet supported by css-select"
            );
        }
        case SelectorType.Attribute: {
            if (selector.namespace != null) {
                throw new Error(
                    "Namespaced attributes are not yet supported by css-select"
                );
            }

            if (!options.xmlMode || options.lowerCaseAttributeNames) {
                selector.name = selector.name.toLowerCase();
            }
            return attributeRules[selector.action](next, selector, options);
        }
        case SelectorType.Pseudo: {
            return compilePseudoSelector(
                next,
                selector,
                options,
                context,
                compileToken
            );
        }
        // Tags
        case SelectorType.Tag: {
            if (selector.namespace != null) {
                throw new Error(
                    "Namespaced tag names are not yet supported by css-select"
                );
            }

            let { name } = selector;

            if (!options.xmlMode || options.lowerCaseTags) {
                name = name.toLowerCase();
            }

            return function tag(elem: ElementNode): boolean {
                return adapter.getName(elem) === name && next(elem);
            };
        }

        // Traversal
        case SelectorType.Descendant: {
            if (
                options.cacheResults === false ||
                typeof WeakSet === "undefined"
            ) {
                return function descendant(elem: ElementNode): boolean {
                    let current: ElementNode | null = elem;

                    while ((current = getElementParent(current, adapter))) {
                        if (next(current)) {
                            return true;
                        }
                    }

                    return false;
                };
            }

            // @ts-expect-error `ElementNode` is not extending object
            const isFalseCache = new WeakSet<ElementNode>();
            return function cachedDescendant(elem: ElementNode): boolean {
                let current: ElementNode | null = elem;

                while ((current = getElementParent(current, adapter))) {
                    if (!isFalseCache.has(current)) {
                        if (adapter.isTag(current) && next(current)) {
                            return true;
                        }
                        isFalseCache.add(current);
                    }
                }

                return false;
            };
        }
        case "_flexibleDescendant": {
            // Include element itself, only used while querying an array
            return function flexibleDescendant(elem: ElementNode): boolean {
                let current: ElementNode | null = elem;

                do {
                    if (next(current)) return true;
                } while ((current = getElementParent(current, adapter)));

                return false;
            };
        }
        case SelectorType.Parent: {
            return function parent(elem: ElementNode): boolean {
                return adapter
                    .getChildren(elem)
                    .some((elem) => adapter.isTag(elem) && next(elem));
            };
        }
        case SelectorType.Child: {
            return function child(elem: ElementNode): boolean {
                const parent = adapter.getParent(elem);
                return parent != null && adapter.isTag(parent) && next(parent);
            };
        }
        case SelectorType.Sibling: {
            const sibling = function sibling(elem: ElementNode): boolean {
                const siblings = adapter.getSiblings(elem);

                for (let i = 0; i < siblings.length; i++) {
                    const currentSibling = siblings[i];
                    if (equals(elem, currentSibling)) break;
                    if (adapter.isTag(currentSibling) && next(currentSibling)) {
                        return true;
                    }
                }

                return false;
            };

            /*
             * Chained sibling combinators (eg. `a ~ b ~ c`) would test every
             * preceding sibling again for every element, which is cubic.
             * When `next` is expensive (there is a traversal or an expensive
             * subselector to the left), remember its result per sibling.
             *
             * Sub-selectors use the cache as well; only `cacheResults: false`
             * turns it off.
             */
            if (
                !(hasExpensiveSubselector || hasTraversal) ||
                !(options.cacheSiblings ?? options.cacheResults !== false) ||
                typeof WeakMap === "undefined"
            ) {
                return sibling;
            }

            let siblingMatchCache = new WeakMap<object, boolean>();

            /*
             * Cached results are only valid while the query context stays the
             * same. If the selector may read the context (through `:scope`,
             * also the one added for relative selectors and by `:has`, or a
             * user-defined alias), keep a copy of the context, and drop the
             * results whenever its length or any of its entries changed, eg.
             * for every `:has` anchor, or when the context array of a
             * compiled query was modified.
             */
            const trackedContext = isContextDependent ? context : undefined;
            let contextSnapshot = trackedContext ? trackedContext.slice() : [];

            return function cachedSibling(elem: ElementNode): boolean {
                if (!isObject(elem)) {
                    return sibling(elem);
                }

                if (
                    trackedContext &&
                    hasContextChanged(contextSnapshot, trackedContext)
                ) {
                    contextSnapshot = trackedContext.slice();
                    siblingMatchCache = new WeakMap();
                }

                const siblings = adapter.getSiblings(elem);

                for (let i = 0; i < siblings.length; i++) {
                    const currentSibling = siblings[i];
                    if (equals(elem, currentSibling)) break;
                    if (!adapter.isTag(currentSibling)) continue;

                    if (!isObject(currentSibling)) {
                        if (next(currentSibling)) return true;
                        continue;
                    }

                    let cached = siblingMatchCache.get(currentSibling);
                    if (cached === undefined) {
                        cached = next(currentSibling);
                        siblingMatchCache.set(currentSibling, cached);
                    }
                    if (cached) return true;
                }

                return false;
            };
        }
        case SelectorType.Adjacent: {
            if (adapter.prevElementSibling) {
                return function adjacent(elem: ElementNode): boolean {
                    const previous = adapter.prevElementSibling!(elem);
                    return previous != null && next(previous);
                };
            }

            return function adjacent(elem: ElementNode): boolean {
                const siblings = adapter.getSiblings(elem);
                let lastElement;

                for (let i = 0; i < siblings.length; i++) {
                    const currentSibling = siblings[i];
                    if (equals(elem, currentSibling)) break;
                    if (adapter.isTag(currentSibling)) {
                        lastElement = currentSibling;
                    }
                }

                return !!lastElement && next(lastElement);
            };
        }
        case SelectorType.Universal: {
            if (selector.namespace != null && selector.namespace !== "*") {
                throw new Error(
                    "Namespaced universal selectors are not yet supported by css-select"
                );
            }

            return next;
        }
    }
}
