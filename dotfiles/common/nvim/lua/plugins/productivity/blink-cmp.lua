-- blink-nerdfont ships a generated Nerd Fonts 3.3 table that misses newer glyphs
-- (e.g. cod-claude). Serve its items from the vendored upstream glyphnames.json
-- matching the installed font instead. To refresh after a font upgrade:
--   curl -fsSL -o data/nerd-fonts-glyphnames.json \
--     https://raw.githubusercontent.com/ryanoasis/nerd-fonts/v<version>/glyphnames.json
local function nerdfont_items()
  local path = vim.fs.joinpath(
    vim.fn.stdpath("config"),
    "data",
    "nerd-fonts-glyphnames.json"
  )
  local glyphs = vim.json.decode(vim.fn.readblob(path))
  glyphs.METADATA = nil
  local names = vim.tbl_keys(glyphs)
  table.sort(names)
  local items = {}
  for _, name in ipairs(names) do
    local icon = glyphs[name].char
    -- Same item shape as blink-nerdfont's generated items.lua.
    items[#items + 1] = {
      label = icon .. " :" .. name,
      insertText = icon,
      textEdit = { newText = ":" .. name },
    }
  end
  return items
end

return {
  -- Autocomplete
  {
    "saghen/blink.cmp",
    init = function()
      -- package.preload is consulted before the plugin's own items module.
      package.preload["blink-nerdfont.items"] = function()
        return { get = nerdfont_items }
      end
    end,
    dependencies = {
      -- common snippets for multiple language
      "rafamadriz/friendly-snippets",
      -- community sources
      "Kaiser-Yang/blink-cmp-avante",
      -- "Kaiser-Yang/blink-cmp-git",
      "MahanRahmati/blink-nerdfont.nvim",
      "moyiz/blink-emoji.nvim",
    },
    version = "1.*",
    opts = {
      keymap = {
        preset = "default",
        ["<Tab>"] = { "select_next", "fallback" },
        ["<S-Tab>"] = { "select_prev", "fallback" },
        ["<C-n>"] = { "snippet_forward", "fallback_to_mappings" },
        ["<C-p>"] = { "snippet_backward", "fallback_to_mappings" },
        ["<CR>"] = { "accept", "fallback" },
      },
      appearance = {
        nerd_font_variant = "mono",
      },
      cmdline = { enabled = true },
      completion = {
        documentation = { auto_show = true },
        trigger = { prefetch_on_insert = true },
        accept = { auto_brackets = { enabled = false } },
        list = { selection = { preselect = false, auto_insert = false } },
      },
      sources = {
        default = {
          -- "git",
          "nerdfont",
          "emoji",
          "lsp",
          "path",
          "snippets",
          "buffer",
        },
        providers = {
          nerdfont = {
            module = "blink-nerdfont",
            name = "Nerd Fonts",
            score_offset = 15,
            opts = { insert = true }, -- Insert nerdfont icon (default) or complete its name
          },
          emoji = {
            module = "blink-emoji",
            name = "Emoji",
            score_offset = 15, -- Tune by preference
            opts = {
              insert = true,
              trigger = function()
                return { ":" }
              end,
            },
          },
        },
      },
      fuzzy = { implementation = "prefer_rust_with_warning" },
    },
    opts_extend = { "sources.default" },
  },
}
