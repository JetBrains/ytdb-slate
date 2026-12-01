import assert from "node:assert/strict"
import { test } from "node:test"
import { CHAT_MODEL, MODEL, type Answer } from "../verification/decision-connection.mts"
import { combine, firstGroupSize, validateMethods } from "../verification/decision-methods.mts"

type Vote = Answer["verdict"]
const labels: Vote[] = ["satisfied", "not satisfied", "invalid evidence"]
const defaults = { presence: "rule", absence: "rule" }

test("a non-enumerable Boolean count cannot supply a vote", () => {
  const votes = Object.defineProperty({}, MODEL, { value: true })
  assert.equal(validateMethods({ defaults, methods: { rule: { kind: "single", votes } } }), undefined)
})

test("all admitted vote shapes stop only at the full verdict in every order", () => {
  for (const kind of ["single", "majority", "both", "combined"]) {
    for (let luna = 0; luna <= 5; luna++) {
      for (let chat = 0; chat <= 5; chat++) {
        const count = luna + chat
        const admitted = kind === "single" ? count === 1
          : kind === "majority" ? luna === 0 && [3, 5].includes(chat)
          : kind === "both" ? luna === 1 && chat === 1 : luna * chat !== 0 && count <= 5
        for (const effort of chat ? ["medium", "high"] : [undefined]) {
          const votes = { ...(luna ? { [MODEL]: luna } : {}), ...(chat ? { [CHAT_MODEL]: chat } : {}) }
          const selection = validateMethods({ defaults, methods: { rule: { kind, votes, ...(effort && { effort }) } } })
          assert.equal(Boolean(selection), admitted, JSON.stringify({ kind, votes }))
          if (!selection) continue
          const method = selection.methods.get("rule")!
          assert.deepEqual(method.models, [...Array(luna).fill(MODEL), ...Array(chat).fill(CHAT_MODEL)])
          const firstSatisfied = Array.from({ length: count }, (_, i) => i + 1)
            .find(size => combine(method, Array<Vote>(size).fill("satisfied")) === "satisfied")
          assert.equal(firstGroupSize(method), firstSatisfied)
          const orders = new Map<string, string>()
          function visit(prefix: Vote[]) {
            if (prefix.length < count) {
              for (const label of labels) visit([...prefix, label])
              return
            }
            const yes = prefix.filter(label => label === "satisfied").length
            const no = prefix.filter(label => label === "not satisfied").length
            const expected = (kind === "both" ? yes === count : yes * 2 > count) ? "satisfied"
              : (kind === "both" ? no > 0 : kind === "combined" ? no * 2 >= count : no * 2 > count)
                ? "not satisfied" : "incomplete evidence"
            const context = JSON.stringify({ kind, votes, prefix })
            assert.equal(combine(method, prefix), expected, context)
            const first = prefix.map((_, i) => combine(method, prefix.slice(0, i + 1))).find(Boolean)
            assert.equal(first, expected, context)
            const multiset = [...prefix].sort().join(",")
            if (orders.has(multiset)) assert.equal(first, orders.get(multiset), context)
            else orders.set(multiset, first!)
          }
          visit([])
        }
      }
    }
  }
})
